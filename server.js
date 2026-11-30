const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// ------------------------------------------------------------
// Database
//  * Turso (hosted SQLite / libSQL) when TURSO_DATABASE_URL is set — used on
//    Vercel, where files do not survive between requests. Every query goes to
//    Turso, so all serverless instances see the same data.
//  * Otherwise a local SQLite file: database/app.db, shared with the PHP
//    backend (includes/db.php). DB_PATH overrides it (scripts/build-db.js).
// Both drivers expose the same synchronous prepare().get/all/run and exec().
// ------------------------------------------------------------
const TURSO_URL = (process.env.TURSO_DATABASE_URL || process.env.LIBSQL_URL || '').trim();
const TURSO_TOKEN = (process.env.TURSO_AUTH_TOKEN || process.env.LIBSQL_AUTH_TOKEN || '').trim();
let db;
let DB_MODE;
if (TURSO_URL) {
  const Database = require('libsql');
  db = new Database(TURSO_URL, { authToken: TURSO_TOKEN });
  DB_MODE = 'turso';
  console.log('Database: Turso (' + TURSO_URL.replace(/^[a-z]+:\/\//, '').split('/')[0] + ')');
} else {
  const { DatabaseSync } = require('node:sqlite');
  const dbDir = path.join(__dirname, 'database');
  try { if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true }); } catch (e) {}
  const legacyDbPath = path.join(__dirname, 'app.db');
  let dbPath = process.env.DB_PATH || path.join(dbDir, 'app.db');
  if (!process.env.DB_PATH && !fs.existsSync(dbPath) && fs.existsSync(legacyDbPath)) {
    // One-time move from the old location in the web root.
    try { fs.renameSync(legacyDbPath, dbPath); } catch (e) { dbPath = legacyDbPath; }
  }
  if (process.env.VERCEL) {
    // Without Turso, Vercel only has a throwaway /tmp copy: logins, names and
    // answers are lost whenever the function restarts.
    console.warn('WARNING: TURSO_DATABASE_URL is not set — using a temporary database that resets. Add Turso keys in Vercel.');
    const tmpPath = path.join('/tmp', 'app.db');
    if (!fs.existsSync(tmpPath) && fs.existsSync(dbPath)) {
      try { fs.copyFileSync(dbPath, tmpPath); } catch (e) {}
    }
    dbPath = tmpPath;
  }
  db = new DatabaseSync(dbPath);
  DB_MODE = process.env.VERCEL ? 'temporary' : 'file';
}

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    phone TEXT NOT NULL,
    batch TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS subjects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    institution TEXT,
    description TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS tutorials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject_id INTEGER NOT NULL,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(subject_id, slug),
    FOREIGN KEY (subject_id) REFERENCES subjects(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tutorial_id INTEGER NOT NULL,
    q_key TEXT NOT NULL,
    code TEXT NOT NULL,
    topic TEXT NOT NULL,
    title TEXT NOT NULL,
    statement TEXT NOT NULL,
    sketch TEXT,
    fig TEXT,
    fig_caption TEXT,
    given_json TEXT NOT NULL,
    hint_json TEXT NOT NULL,
    seed TEXT,
    parts_json TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    original TEXT NOT NULL,
    sort_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(tutorial_id, q_key),
    UNIQUE(tutorial_id, code),
    FOREIGN KEY (tutorial_id) REFERENCES tutorials(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tutorial_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    description TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (tutorial_id) REFERENCES tutorials(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS pdfs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tutorial_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    description TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (tutorial_id) REFERENCES tutorials(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS slides (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tutorial_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    description TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (tutorial_id) REFERENCES tutorials(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tutorial_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    description TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (tutorial_id) REFERENCES tutorials(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS content_blocks (
    block_key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    user_name TEXT NOT NULL,
    user_email TEXT NOT NULL,
    is_admin INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS contact_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT DEFAULT 'General Inquiry',
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    message TEXT NOT NULL,
    is_read INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

try {
  db.exec('ALTER TABLE sessions ADD COLUMN is_admin INTEGER DEFAULT 0;');
} catch (e) {}
// Students sign in with their Student ID only.
try {
  db.exec('ALTER TABLE users ADD COLUMN student_id TEXT;');
} catch (e) {}
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_student_id ON users(student_id);');
} catch (e) {}

// Student activity: logins and every answer checked in the workbook.
db.exec(`
  CREATE TABLE IF NOT EXISTS student_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    tutorial_id TEXT,
    question_key TEXT,
    question_code TEXT,
    question_title TEXT,
    part_index INTEGER,
    part_label TEXT,
    answer TEXT,
    result TEXT,
    first_try INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_activity_user ON student_activity(user_id, id);
`);

function logActivity(userId, kind, fields = {}) {
  try {
    db.prepare(`INSERT INTO student_activity (user_id, kind, tutorial_id, question_key, question_code, question_title,
      part_index, part_label, answer, result, first_try) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(userId, kind, fields.tutorial_id ?? null, fields.question_key ?? null, fields.question_code ?? null,
        fields.question_title ?? null, fields.part_index ?? null, fields.part_label ?? null,
        fields.answer ?? null, fields.result ?? null, fields.first_try ? 1 : 0);
  } catch (e) {
    console.error('logActivity failed:', e.message);
  }
}

// Subjects a student has chosen at login (one row per student per subject).
db.exec(`
  CREATE TABLE IF NOT EXISTS enrollments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    subject_id INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, subject_id)
  );
`);

// A student who has not given a name yet still has the placeholder "Student <ID>".
const needsName = (name, studentId) => !name || name === 'Student ' + studentId;

// Entering this code in the Student ID box opens the admin panel.
const ADMIN_CODE = process.env.ADMIN_CODE || '110071';

// Seed Data helper
function seedData() {
  // Check if subject exists
  const checkSubj = db.prepare('SELECT id FROM subjects WHERE slug = ?').get('mcen2003-machine-dynamics');
  let subjectId;
  if (!checkSubj) {
    const insertSubj = db.prepare(`
      INSERT INTO subjects (slug, name, institution, description, sort_order)
      VALUES (?, ?, ?, ?, ?)
    `);
    const res = insertSubj.run('mcen2003-machine-dynamics', 'MCEN2003 Machine Dynamics', 'Curtin University', 'Interactive Tutorial Workbook for Kinematics.', 1);
    subjectId = res.lastInsertRowid;
  } else {
    subjectId = checkSubj.id;
  }

  // Check if tutorial exists
  const checkTut = db.prepare('SELECT id FROM tutorials WHERE subject_id = ? AND slug = ?').get(subjectId, 'tutorial-1');
  let tutorialId;
  if (!checkTut) {
    const insertTut = db.prepare(`
      INSERT INTO tutorials (subject_id, slug, title, description, sort_order)
      VALUES (?, ?, ?, ?, ?)
    `);
    const res = insertTut.run(subjectId, 'tutorial-1', 'Tutorial 1 — Kinematics', 'Interactive tutorial questions with diagrams & step-by-step reasoning.', 1);
    tutorialId = res.lastInsertRowid;
  } else {
    tutorialId = checkTut.id;
  }

  // Seed questions if empty
  const qCount = db.prepare('SELECT COUNT(*) as cnt FROM questions WHERE tutorial_id = ?').get(tutorialId);
  if (qCount.cnt === 0) {
    const questionsSeedPath = path.join(__dirname, 'seed', 'questions_seed.json');
    if (fs.existsSync(questionsSeedPath)) {
      const questionsData = JSON.parse(fs.readFileSync(questionsSeedPath, 'utf8'));
      const insertQ = db.prepare(`
        INSERT INTO questions (
          tutorial_id, q_key, code, topic, title, statement, sketch, fig, fig_caption,
          given_json, hint_json, seed, parts_json, steps_json, original, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let order = 10;
      for (const q of questionsData) {
        insertQ.run(
          tutorialId,
          q.id,
          q.code,
          q.topic,
          q.title,
          q.statement,
          q.sketch || null,
          q.fig || null,
          q.figCap || null,
          JSON.stringify(q.given),
          JSON.stringify(q.hint),
          q.seed || null,
          JSON.stringify(q.parts),
          JSON.stringify(q.steps),
          q.original,
          order
        );
        order += 10;
      }
      console.log(`Seeded ${questionsData.length} questions for Tutorial 1.`);
    }
  }

  // Seed formula sheet if empty
  const checkFS = db.prepare('SELECT block_key FROM content_blocks WHERE block_key = ?').get('formula_sheet');
  if (!checkFS) {
    const fsSeedPath = path.join(__dirname, 'seed', 'formula_sheet_seed.json');
    if (fs.existsSync(fsSeedPath)) {
      const fsData = fs.readFileSync(fsSeedPath, 'utf8');
      db.prepare('INSERT INTO content_blocks (block_key, value_json) VALUES (?, ?)').run('formula_sheet', fsData);
      console.log('Seeded formula_sheet.');
    }
  }

  // Seed videos if empty
  const vCount = db.prepare('SELECT COUNT(*) as cnt FROM videos WHERE tutorial_id = ?').get(tutorialId);
  if (vCount && vCount.cnt === 0) {
    const insertV = db.prepare('INSERT INTO videos (tutorial_id, title, url, description, sort_order) VALUES (?, ?, ?, ?, ?)');
    insertV.run(tutorialId, 'Kinematics of Particles & Rigid Bodies - Concept Overview', 'https://www.youtube.com/watch?v=XTO8A2eB6C8', 'Step-by-step introduction to linear, angular, and relative velocity/acceleration equations.', 10);
    insertV.run(tutorialId, 'Relative Velocity & Acceleration Analysis in Planar Mechanisms', 'https://www.youtube.com/watch?v=0kF170-xTlg', 'Detailed walkthrough of relative motion equations for multi-link planar mechanisms.', 20);
    console.log('Seeded videos for Tutorial 1.');
  }

  // Seed pdfs if empty
  const pCount = db.prepare('SELECT COUNT(*) as cnt FROM pdfs WHERE tutorial_id = ?').get(tutorialId);
  if (pCount && pCount.cnt === 0) {
    const insertP = db.prepare('INSERT INTO pdfs (tutorial_id, title, url, description, sort_order) VALUES (?, ?, ?, ?, ?)');
    insertP.run(tutorialId, 'Tutorial 1 Kinematics - Lecture & Workbook Guide', 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf', 'Complete lecture notes on linear and rotational kinematics equations.', 10);
    insertP.run(tutorialId, 'Kinematics Formulas & Vector Derivations Sheet', 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf', 'Quick reference PDF with kinematic vector component definitions and unit conversions.', 20);
    console.log('Seeded PDFs for Tutorial 1.');
  }

  // Seed notes if empty
  const nCount = db.prepare('SELECT COUNT(*) as cnt FROM notes WHERE tutorial_id = ?').get(tutorialId);
  if (nCount && nCount.cnt === 0) {
    const insertN = db.prepare('INSERT INTO notes (tutorial_id, title, description, content, sort_order) VALUES (?, ?, ?, ?, ?)');
    insertN.run(tutorialId, 'Summary of Rectilinear & Curvilinear Motion', 'Core Kinematics Summary', "Key principles:\n1) Rectilinear motion: v = ds/dt, a = dv/dt. Constant acceleration: v = u + at, s = ut + 0.5*a*t².\n2) Curvilinear motion in Cartesian and Polar components: v_r = ṙ, v_θ = rθ̇, a_r = r̈ - rθ̇², a_θ = rθ̈ + 2ṙθ̇.", 10);
    insertN.run(tutorialId, 'Relative Motion Vector Analysis Guide', 'Vector Derivations Guide', "For two points A and B on a rigid body:\nv_B = v_A + v_B/A where v_B/A = ω × r_B/A.\nRemember to separate into i and j vector components before solving for unknown scalar magnitudes.", 20);
    console.log('Seeded notes for Tutorial 1.');
  }
}

seedData();

// ------------------------------------------------------------
// File-based tutorial content: seed/tutorials/*.json
// Each file describes one tutorial (new, or an existing one by slug such as
// "tutorial-1") and its questions, videos, PDFs, notes and formula sheet.
// The files in git are the source of truth: questions are upserted by their
// "id" (q_key), and videos / PDFs / notes are added when their title is new.
// See .claude/skills/add-tutorial/SKILL.md for the file format.
// ------------------------------------------------------------
function seedTutorialFiles() {
  const dir = path.join(__dirname, 'seed', 'tutorials');
  if (!fs.existsSync(dir)) return;
  const subj = db.prepare('SELECT id FROM subjects WHERE slug = ?').get('mcen2003-machine-dynamics');
  if (!subj) return;

  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  for (const file of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    } catch (e) {
      console.error(`Skipping seed/tutorials/${file}: ${e.message}`);
      continue;
    }
    if (!data.slug) {
      console.error(`Skipping seed/tutorials/${file}: missing "slug"`);
      continue;
    }

    let tut = db.prepare('SELECT id FROM tutorials WHERE subject_id = ? AND slug = ?').get(subj.id, data.slug);
    if (!tut) {
      if (!data.title) {
        console.error(`Skipping seed/tutorials/${file}: new tutorial needs a "title"`);
        continue;
      }
      const r = db.prepare('INSERT INTO tutorials (subject_id, slug, title, description, sort_order) VALUES (?, ?, ?, ?, ?)')
        .run(subj.id, data.slug, data.title, data.description || null, data.sort_order || 0);
      tut = { id: Number(r.lastInsertRowid) };
    } else if (data.title) {
      db.prepare('UPDATE tutorials SET title = ?, description = ?, sort_order = ? WHERE id = ?')
        .run(data.title, data.description || null, data.sort_order || 0, tut.id);
    }
    const tid = tut.id;

    let added = 0, updated = 0;
    for (const q of data.questions || []) {
      const vals = [
        q.code, q.topic, q.title, q.statement,
        q.sketch || null, q.fig || null, q.figCap || null,
        JSON.stringify(q.given || []), JSON.stringify(q.hint || {}), q.seed || null,
        JSON.stringify(q.parts || []), JSON.stringify(q.steps || []), q.original || '',
      ];
      const existing = db.prepare('SELECT id FROM questions WHERE tutorial_id = ? AND q_key = ?').get(tid, q.id);
      if (existing) {
        db.prepare(`UPDATE questions SET code = ?, topic = ?, title = ?, statement = ?, sketch = ?, fig = ?, fig_caption = ?,
          given_json = ?, hint_json = ?, seed = ?, parts_json = ?, steps_json = ?, original = ? WHERE id = ?`)
          .run(...vals, existing.id);
        updated++;
      } else {
        const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM questions WHERE tutorial_id = ?').get(tid).m;
        db.prepare(`INSERT INTO questions (tutorial_id, q_key, code, topic, title, statement, sketch, fig, fig_caption,
          given_json, hint_json, seed, parts_json, steps_json, original, sort_order)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(tid, q.id, ...vals, q.sort_order || max + 10);
        added++;
      }
    }

    const addByTitle = (table, cols, items) => {
      let n = 0;
      for (const it of items || []) {
        if (!it.title) continue;
        if (db.prepare(`SELECT id FROM ${table} WHERE tutorial_id = ? AND title = ?`).get(tid, it.title)) continue;
        const max = db.prepare(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM ${table} WHERE tutorial_id = ?`).get(tid).m;
        db.prepare(`INSERT INTO ${table} (tutorial_id, ${cols.join(', ')}, sort_order) VALUES (?, ${cols.map(() => '?').join(', ')}, ?)`)
          .run(tid, ...cols.map((c) => it[c] == null ? null : it[c]), it.sort_order || max + 10);
        n++;
      }
      return n;
    };
    const v = addByTitle('videos', ['title', 'url', 'description'], data.videos);
    const p = addByTitle('pdfs', ['title', 'url', 'description'], data.pdfs);
    const n = addByTitle('notes', ['title', 'description', 'content'], data.notes);
    const sl = addByTitle('slides', ['title', 'url', 'description'], data.slides);

    if (data.formula_sheet) {
      db.prepare(`INSERT INTO content_blocks (block_key, value_json) VALUES (?, ?)
        ON CONFLICT(block_key) DO UPDATE SET value_json = excluded.value_json`)
        .run('formula_sheet_t' + tid, JSON.stringify(data.formula_sheet));
    }

    if (added || v || p || n || sl) {
      console.log(`seed/tutorials/${file}: ${added} question(s) added, ${updated} updated, ${v} video(s), ${p} PDF(s), ${sl} slide deck(s), ${n} note(s).`);
    }
  }
}

seedTutorialFiles();

// Module-level HTML escaper (some routes define their own local copy).
function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Helper to get session user
function getSessionUser(req) {
  const token = req.cookies.session_token;
  if (!token) return null;
  const sess = db.prepare('SELECT user_id, user_name, user_email, is_admin FROM sessions WHERE token = ?').get(token);
  if (!sess) return null;
  return { id: sess.user_id, name: sess.user_name, email: sess.user_email, is_admin: sess.is_admin === 1 };
}

// API Routes
// Quick check that the deployed site can reach its database:
// open /api/health in the browser. "database": "turso" means saved data persists.
app.get(['/api/health', '/api/health.php'], (req, res) => {
  try {
    const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    res.json({
      ok: true,
      database: DB_MODE,
      persistent: DB_MODE !== 'temporary',
      subjects: n('subjects'), tutorials: n('tutorials'), questions: n('questions'), students: n('users'),
    });
  } catch (e) {
    res.status(500).json({ ok: false, database: DB_MODE, error: e.message });
  }
});

app.get('/api/me.php', (req, res) => {
  const user = getSessionUser(req);
  res.json({ user });
});

app.post('/api/demo_login.php', (req, res) => {
  const demoEmail = 'demo@mcen2003.local';
  const demoName = 'Demo Student';
  let user = db.prepare('SELECT id, name, email FROM users WHERE email = ?').get(demoEmail);

  if (!user) {
    const insert = db.prepare('INSERT INTO users (name, email, phone, batch, password_hash) VALUES (?, ?, ?, ?, ?)');
    const result = insert.run(demoName, demoEmail, '0000000000', 'Demo', 'demohash');
    user = { id: result.lastInsertRowid, name: demoName, email: demoEmail };
  }

  const token = 'token_' + Math.random().toString(36).substring(2) + Date.now().toString(36);
  db.prepare('INSERT INTO sessions (token, user_id, user_name, user_email, is_admin) VALUES (?, ?, ?, ?, ?)').run(token, user.id, user.name, user.email, 0);

  res.cookie('session_token', token, { httpOnly: true });
  res.json({ ok: true, user });
});

// Student ID login: an unknown ID is signed up on the spot, a known ID is
// logged back in to its account. The admin code opens the admin panel.
// /api/signup.php is kept as an alias so old links keep working.
app.post(['/api/login.php', '/api/signup.php'], (req, res) => {
  const studentId = String((req.body && req.body.student_id) || '').trim().toUpperCase();
  if (!studentId) {
    return res.status(422).json({ error: 'Please enter your Student ID.' });
  }

  const newToken = (prefix) => prefix + crypto.randomBytes(24).toString('hex');

  if (studentId === ADMIN_CODE) {
    const token = newToken('admin_token_');
    db.prepare('INSERT INTO sessions (token, user_id, user_name, user_email, is_admin) VALUES (?, ?, ?, ?, ?)').run(token, 0, 'Dr. Raju Ahamed', 'admin', 1);
    res.cookie('session_token', token, { httpOnly: true, sameSite: 'lax' });
    return res.json({ ok: true, admin: true });
  }

  if (!/^[A-Z0-9-]{3,20}$/.test(studentId)) {
    return res.status(422).json({ error: 'Student ID should be 3–20 letters or numbers.' });
  }

  // Students pick a subject at login; it is saved as an enrolment.
  const subjKey = String((req.body && req.body.subject) || '').trim();
  const subject = subjKey
    ? db.prepare('SELECT id, slug, name FROM subjects WHERE slug = ? OR CAST(id AS TEXT) = ?').get(subjKey, subjKey)
    : null;
  if (!subject) {
    return res.status(422).json({ error: 'Please select your subject.' });
  }

  let user = db.prepare('SELECT id, name, student_id FROM users WHERE student_id = ?').get(studentId);
  let created = false;
  if (!user) {
    const name = 'Student ' + studentId;
    const result = db.prepare('INSERT INTO users (name, email, phone, batch, password_hash, student_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, studentId.toLowerCase() + '@student.id', '', '', '', studentId);
    user = { id: Number(result.lastInsertRowid), name, student_id: studentId };
    created = true;
  }

  const token = newToken('token_');
  db.prepare('INSERT INTO sessions (token, user_id, user_name, user_email, is_admin) VALUES (?, ?, ?, ?, ?)').run(token, user.id, user.name, studentId, 0);
  db.prepare('INSERT OR IGNORE INTO enrollments (user_id, subject_id) VALUES (?, ?)').run(user.id, subject.id);
  logActivity(user.id, created ? 'signup' : 'login', { tutorial_id: null, question_title: subject.name });
  res.cookie('session_token', token, { httpOnly: true, sameSite: 'lax' });
  res.json({ ok: true, created, needs_name: needsName(user.name, studentId), subject: { id: subject.id, slug: subject.slug, name: subject.name }, user: { id: user.id, name: user.name, student_id: studentId } });
});

// The logged-in student's own portal data: profile, enrolled subjects with
// per-tutorial progress and question-wise answers, and recent activity.
// Students see only their own answers and right/wrong — never the solutions.
app.get('/api/portal.php', (req, res) => {
  const me = getSessionUser(req);
  if (!me || me.is_admin || !me.id) return res.status(401).json({ error: 'Please log in with your Student ID.' });
  const user = db.prepare('SELECT id, name, student_id, created_at FROM users WHERE id = ?').get(me.id);
  if (!user) return res.status(401).json({ error: 'Account not found. Please log in again.' });
  res.json(buildPortal(user));
});

function buildPortal(user) {
  const subjects = db.prepare(`
    SELECT s.id, s.slug, s.name, s.institution, e.created_at AS enrolled_at
    FROM enrollments e JOIN subjects s ON s.id = e.subject_id
    WHERE e.user_id = ? ORDER BY e.created_at ASC, s.id ASC`).all(user.id);

  // Latest answer per tutorial/question/part, with attempt count and first-try result.
  const latest = db.prepare(`
    SELECT a.tutorial_id, a.question_key, a.question_code, a.question_title, a.part_index, a.part_label,
      a.answer, a.result, a.created_at, g.cnt,
      (SELECT f.result FROM student_activity f WHERE f.user_id = a.user_id AND f.kind = 'answer' AND f.first_try = 1
         AND f.tutorial_id IS a.tutorial_id AND f.question_key IS a.question_key AND f.part_index IS a.part_index
       ORDER BY f.id LIMIT 1) AS first_result
    FROM student_activity a
    JOIN (SELECT MAX(id) AS mid, COUNT(*) AS cnt FROM student_activity
          WHERE user_id = ? AND kind = 'answer'
          GROUP BY tutorial_id, question_key, part_index) g ON a.id = g.mid
    ORDER BY a.question_code, a.part_index`).all(user.id);
  const byTut = {};
  for (const r of latest) (byTut[String(r.tutorial_id)] = byTut[String(r.tutorial_id)] || []).push(r);

  let totalParts = 0, totalCorrect = 0, totalAnswers = 0;
  const outSubjects = subjects.map((s) => {
    const tutorials = db.prepare('SELECT id, slug, title, description FROM tutorials WHERE subject_id = ? ORDER BY sort_order ASC, id ASC').all(s.id)
      .map((t) => {
        const qs = db.prepare('SELECT q_key, code, title, parts_json FROM questions WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(t.id);
        const rows = byTut[String(t.id)] || [];
        let parts = 0, correct = 0, attempts = 0;
        const questions = qs.map((q) => {
          let partList = [];
          try { partList = JSON.parse(q.parts_json || '[]'); } catch (e) {}
          const mine = rows.filter((r) => r.question_key === q.q_key);
          const partsOut = partList.map((p, i) => {
            const r = mine.find((m) => m.part_index === i);
            parts++;
            if (r) { attempts += r.cnt; if (r.result === 'correct') correct++; }
            return r
              ? { label: p.label || ('Part ' + (i + 1)), answer: r.answer, result: r.result, first: r.first_result, attempts: r.cnt, when: r.created_at }
              : { label: p.label || ('Part ' + (i + 1)), answer: null, result: null, first: null, attempts: 0, when: null };
          });
          const done = partsOut.filter((p) => p.result === 'correct').length;
          return { code: q.code, title: q.title, parts: partsOut, correct: done, total: partsOut.length, tried: mine.length > 0 };
        });
        totalParts += parts; totalCorrect += correct; totalAnswers += attempts;
        return {
          id: t.id, slug: t.slug, title: t.title, description: t.description,
          questions_total: qs.length, questions_tried: questions.filter((q) => q.tried).length,
          parts_total: parts, parts_correct: correct, answers: attempts,
          percent: parts ? Math.round((correct / parts) * 100) : 0,
          questions,
        };
      });
    return { id: s.id, slug: s.slug, name: s.name, institution: s.institution, enrolled_at: s.enrolled_at, tutorials };
  });

  const tutTitles = {};
  db.prepare('SELECT id, title FROM tutorials').all().forEach((t) => { tutTitles[String(t.id)] = t.title; });
  const activity = db.prepare('SELECT kind, tutorial_id, question_code, question_title, part_label, answer, result, created_at FROM student_activity WHERE user_id = ? ORDER BY id DESC LIMIT 100')
    .all(user.id)
    .map((a) => ({
      kind: a.kind, when: a.created_at, result: a.result, answer: a.answer,
      question: a.kind === 'answer' ? a.question_code : null, part: a.part_label,
      tutorial: a.kind === 'answer' ? (tutTitles[String(a.tutorial_id)] || null) : null,
      subject: a.kind !== 'answer' ? a.question_title : null,
    }));
  const logins = db.prepare("SELECT COUNT(*) AS n FROM student_activity WHERE user_id = ? AND kind IN ('login','signup')").get(user.id).n;

  return {
    user: { id: user.id, name: user.name, student_id: user.student_id, created_at: user.created_at, needs_name: needsName(user.name, user.student_id) },
    stats: { parts_total: totalParts, parts_correct: totalCorrect, answers: totalAnswers, logins,
             percent: totalParts ? Math.round((totalCorrect / totalParts) * 100) : 0 },
    subjects: outSubjects,
    activity,
  };
}

// The student's own name, asked for after their first Student ID login.
app.post('/api/profile.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || user.is_admin || !user.id) return res.status(401).json({ error: 'Please log in with your Student ID first.' });
  const name = String((req.body && req.body.name) || '').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 80) {
    return res.status(422).json({ error: 'Please enter your name (2–80 characters).' });
  }
  db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, user.id);
  db.prepare('UPDATE sessions SET user_name = ? WHERE user_id = ? AND is_admin = 0').run(name, user.id);
  res.json({ ok: true, user: { id: user.id, name } });
});

// Answers a student checks in the workbook. The workbook marks each part
// correct/wrong itself; this records what was entered and the result.
app.post('/api/activity.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || user.is_admin || !user.id) return res.json({ ok: false, skipped: true });
  const b = req.body || {};
  const clip = (v, n) => (v == null ? null : String(v).slice(0, n));
  const q = b.question || {};
  const attempts = Array.isArray(b.attempts) ? b.attempts.slice(0, 30) : [];
  for (const a of attempts) {
    if (!a || a.answer == null || String(a.answer).trim() === '') continue;
    logActivity(user.id, 'answer', {
      tutorial_id: clip(b.tutorial_id, 40),
      question_key: clip(q.id, 60),
      question_code: clip(q.code, 40),
      question_title: clip(q.title, 300),
      part_index: Number.isInteger(a.part) ? a.part : null,
      part_label: clip(a.label, 300),
      answer: clip(a.answer, 500),
      result: a.result === 'correct' ? 'correct' : 'wrong',
      first_try: !!a.first,
    });
  }
  res.json({ ok: true });
});

app.post('/api/logout.php', (req, res) => {
  const token = req.cookies.session_token;
  if (token) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }
  res.clearCookie('session_token');
  res.json({ ok: true });
});

app.get('/api/subjects.php', (req, res) => {
  const rows = db.prepare(`
    SELECT s.id, s.slug, s.name, s.institution, s.description,
           (SELECT COUNT(*) FROM tutorials t WHERE t.subject_id = s.id) AS tutorial_count
    FROM subjects s ORDER BY s.sort_order ASC, s.id ASC
  `).all();
  res.json({ subjects: rows });
});

app.get('/api/tutorials.php', (req, res) => {
  const slug = (req.query.subject || '').toString().trim();
  if (!slug) {
    return res.status(422).json({ error: 'subject is required' });
  }

  const subject = db.prepare('SELECT id, slug, name, institution, description FROM subjects WHERE slug = ?').get(slug);
  if (!subject) {
    return res.status(404).json({ error: 'Subject not found' });
  }

  const tutorials = db.prepare(`
    SELECT t.id, t.slug, t.title, t.description,
           (SELECT COUNT(*) FROM questions q WHERE q.tutorial_id = t.id) AS question_count,
           (SELECT COUNT(*) FROM videos v WHERE v.tutorial_id = t.id) AS video_count
    FROM tutorials t WHERE t.subject_id = ? ORDER BY t.sort_order ASC, t.id ASC
  `).all(subject.id);

  res.json({ subject, tutorials });
});

app.get('/api/questions.php', (req, res) => {
  let tutorialId = parseInt(req.query.tutorial, 10) || 0;
  if (!tutorialId) {
    const first = db.prepare('SELECT id FROM tutorials ORDER BY id ASC LIMIT 1').get();
    tutorialId = first ? first.id : 0;
  }

  const tutorial = db.prepare(`
    SELECT t.id, t.title, t.description, s.name AS subject_name
    FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?
  `).get(tutorialId);

  if (!tutorial) {
    return res.status(404).json({ error: 'Tutorial not found' });
  }

  const rows = db.prepare('SELECT * FROM questions WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);

  const questions = rows.map((r) => {
    const q = {
      id: r.q_key,
      code: r.code,
      topic: r.topic,
      title: r.title,
      statement: r.statement,
      given: JSON.parse(r.given_json),
      hint: JSON.parse(r.hint_json),
      parts: JSON.parse(r.parts_json),
      steps: JSON.parse(r.steps_json),
      original: r.original,
    };
    if (r.sketch) q.sketch = r.sketch;
    if (r.fig) q.fig = r.fig;
    if (r.fig_caption) q.figCap = r.fig_caption;
    if (r.seed) q.seed = r.seed;
    return q;
  });

  res.json({
    tutorial: {
      id: tutorial.id,
      title: tutorial.title,
      description: tutorial.description,
      subject_name: tutorial.subject_name,
    },
    questions,
  });
});

app.get('/api/formula_sheet.php', (req, res) => {
  const tutorialId = parseInt(req.query.tutorial, 10) || 0;
  let row = null;
  if (tutorialId) {
    row = db.prepare('SELECT value_json FROM content_blocks WHERE block_key = ?').get('formula_sheet_t' + tutorialId);
  }
  if (!row) {
    row = db.prepare('SELECT value_json FROM content_blocks WHERE block_key = ?').get('formula_sheet');
  }

  res.json({ formula_sheet: row ? JSON.parse(row.value_json) : null });
});

app.get('/api/videos.php', (req, res) => {
  let tutorialId = parseInt(req.query.tutorial, 10) || 0;
  if (!tutorialId) {
    const first = db.prepare('SELECT id FROM tutorials ORDER BY id ASC LIMIT 1').get();
    tutorialId = first ? first.id : 0;
  }

  const videos = db.prepare('SELECT title, url, description FROM videos WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);
  res.json({ videos });
});

app.post('/api/contact.php', (req, res) => {
  const { name, email, phone, message, type } = req.body || {};
  if (!name || !email || !phone || !message) {
    return res.status(422).json({ error: 'All fields (Name, Email, Phone, Message) are required.' });
  }

  const stmt = db.prepare('INSERT INTO contact_messages (type, name, email, phone, message) VALUES (?, ?, ?, ?, ?)');
  stmt.run((type || 'General Inquiry').toString().trim(), name.toString().trim(), email.toString().trim(), phone.toString().trim(), message.toString().trim());

  res.json({ ok: true, message: 'Thank you! Your message has been sent successfully.' });
});

app.post('/api/ai_generate_question.php', async (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) {
    return res.status(401).json({ error: 'Not authorized' });
  }

  const { provider = 'gemini', api_key, prompt, topic, image_base64 } = req.body || {};
  const apiKey = (api_key || '').trim();
  const rawPrompt = (prompt || '').trim();

  if (!rawPrompt) {
    return res.status(400).json({ error: 'Please enter a prompt or question idea.' });
  }
  if (!apiKey) {
    return res.status(400).json({ error: 'API Key is required. Please enter your Gemini or DeepSeek API key.' });
  }

  const systemPrompt = `You are a professor in Machine Dynamics and Engineering Mechanics. Create a high-quality university practice question based on the user prompt and optional image. Output MUST be a single raw valid JSON object (DO NOT wrap in markdown or \`\`\`json codeblocks) matching this EXACT schema:

{
  "code": "T1.X",
  "topic": "Topic Name",
  "title": "Short Question Title",
  "statement": "Complete clear problem statement with numerical values and units.",
  "sketch": "Brief note on sketching/drawing before solving (or empty).",
  "given": [
    ["label", "value"]
  ],
  "hint": {
    "approach": "General physical approach and method",
    "formulas": ["formula 1", "formula 2"],
    "plan": ["Step 1 plan", "Step 2 plan"],
    "tip": "Useful tip for avoiding common mistakes"
  },
  "parts": [
    { "label": "(a) Question part 1", "value": 12.5, "unit": "m/s" }
  ],
  "steps": [
    { "t": "Step 1: Title", "d": "Step 1 detailed working with calculations." }
  ],
  "original": "Full worked solution text with all formulas and final numerical answers.",
  "seed": "Variables seed for built-in calculator"
}
${topic ? '\nTopic Context: ' + topic : ''}`;

  try {
    if (provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
      const parts = [{ text: systemPrompt + '\n\nUser Request: ' + rawPrompt }];

      if (image_base64 && image_base64.includes('base64,')) {
        const [meta, data] = image_base64.split('base64,');
        const mimeMatch = meta.match(/data:([^;]+);/);
        const mime = mimeMatch ? mimeMatch[1] : 'image/png';
        parts.push({
          inline_data: { mime_type: mime, data }
        });
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { response_mime_type: 'application/json' }
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        return res.status(500).json({ error: `Gemini API call failed (HTTP ${response.status}): ${errText.substring(0, 150)}` });
      }

      const resData = await response.json();
      const text = resData.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleanJson = text.trim().replace(/^```(json)?|```$/gm, '').trim();
      const parsed = JSON.parse(cleanJson);

      return res.json({ success: true, data: parsed });
    } else {
      // DeepSeek API
      const url = 'https://api.deepseek.com/chat/completions';
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: rawPrompt }
          ],
          response_format: { type: 'json_object' }
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        return res.status(500).json({ error: `DeepSeek API call failed (HTTP ${response.status}): ${errText.substring(0, 150)}` });
      }

      const resData = await response.json();
      const text = resData.choices?.[0]?.message?.content || '';
      const cleanJson = text.trim().replace(/^```(json)?|```$/gm, '').trim();
      const parsed = JSON.parse(cleanJson);

      return res.json({ success: true, data: parsed });
    }
  } catch (err) {
    return res.status(500).json({ error: 'AI Generation error: ' + err.message });
  }
});

// Admin Layout Renderer
function renderAdminLayout(title, activeTab, contentHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Admin Panel</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500&display=swap">
<link rel="stylesheet" href="/admin/admin.css">
<style>
html{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#F8FAFC;color:#1E293B;font-family:"IBM Plex Sans","Segoe UI",sans-serif;font-size:14px}
a{color:inherit}
svg{width:17px;height:17px;max-width:17px;max-height:17px;flex-shrink:0}

.admin-shell{display:flex;min-height:100vh}

.admin-sidebar{
  width:230px;flex-shrink:0;background:#FFFFFF;border-right:1px solid #E2E8F0;
  display:flex;flex-direction:column;position:sticky;top:0;height:100vh;
}
.admin-brand{padding:20px 20px 16px;border-bottom:1px solid #E2E8F0}
.admin-brand-mark{display:block;font-weight:800;font-size:17px;color:#0F172A;letter-spacing:-0.01em}
.admin-brand-sub{display:block;font-size:12px;color:#94A3B8;margin-top:2px}

.admin-nav{flex:1;padding:14px 10px;display:flex;flex-direction:column;gap:2px}
.admin-nav a{
  display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:8px;
  color:#475569;text-decoration:none;font-size:13.5px;font-weight:500;
}
.admin-nav a svg{width:17px;height:17px;flex-shrink:0}
.admin-nav a:hover{background:#F1F5F9;color:#102A56}
.admin-nav a.active{background:#EEF2FF;color:#102A56;font-weight:700}

.admin-logout{
  display:flex;align-items:center;gap:10px;margin:10px;padding:10px 12px;border-radius:8px;
  color:#AF3728;text-decoration:none;font-size:13.5px;font-weight:600;
}
.admin-logout svg{width:17px;height:17px}
.admin-logout:hover{background:#FDECEA}

.admin-main{flex:1;min-width:0;display:flex;flex-direction:column}
.admin-topbar{background:#FFFFFF;border-bottom:1px solid #E2E8F0;padding:18px 28px}
.admin-topbar h1{font-size:19px;margin:0;color:#0F172A;letter-spacing:-0.01em}
.admin-back{display:inline-block;font-size:12.5px;color:#5B7FA6;text-decoration:none;margin-bottom:4px}
.admin-back:hover{color:#102A56}
.admin-content{padding:26px 28px 60px;max-width:1100px}

.card{background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;padding:20px 22px;margin-bottom:18px;box-shadow:0 1px 2px rgba(15,23,42,.02)}
.card h2{font-size:12.5px;text-transform:uppercase;letter-spacing:.06em;color:#94A3B8;margin:0 0 14px 0;font-weight:700}

.toolbar{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;gap:12px;flex-wrap:wrap}
.meta{color:#64748B;font-size:13px}

.btn{
  display:inline-flex;align-items:center;gap:7px;border:none;border-radius:8px;
  padding:9px 16px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none;
}
.btn-primary{background:#102A56;color:#FFFFFF}
.btn-primary:hover{background:#0D2246}
.btn-outline{background:#FFFFFF;border:1.5px solid #CBD5E1;color:#334155}
.btn-outline:hover{border-color:#102A56;color:#102A56}
.btn-danger{background:none;border:1.5px solid #F3B7AC;color:#AF3728}
.btn-danger:hover{background:#FDECEA}
.btn-sm{padding:6px 12px;font-size:12px}

table{width:100%;border-collapse:collapse;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:11px 14px;border-bottom:1px solid #EEF1F5;font-size:13.5px}
th{color:#94A3B8;font-weight:700;text-transform:uppercase;font-size:10.5px;letter-spacing:.06em;background:#F8FAFC}
tr:last-child td{border-bottom:none}
tbody tr:hover{background:#FAFBFD}
.code-chip{font-family:"IBM Plex Mono",monospace;color:#102A56;background:#EEF2FF;padding:2px 8px;border-radius:5px;font-size:12px}
.stu-link{color:#102A56;text-decoration:none}
.stu-link:hover{text-decoration:underline}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}
.pill-ok{background:#E0F0E6;color:#2B7A51}
.pill-bad{background:#F9E5E1;color:#AF3728}
.stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:24px}
.stat{padding:14px 16px}
.stat-v{font-size:18px;font-weight:700;color:#0F172A;margin-top:4px;word-break:break-word}
.sec-h{font-size:16px;margin:24px 0 12px;color:#0F172A}
td code{font-family:"IBM Plex Mono",monospace;font-size:13px;background:#F1F5F9;padding:1px 6px;border-radius:4px}
.row-actions{display:flex;gap:14px;align-items:center;justify-content:flex-end}
.row-actions a{color:#5B7FA6;text-decoration:none;font-size:12.5px}
.row-actions a:hover{color:#102A56}
.row-actions form{display:inline}
.row-actions button{background:none;border:none;color:#AF3728;font:inherit;font-size:12.5px;cursor:pointer;padding:0}
.row-actions button:hover{text-decoration:underline}

.empty{padding:44px 20px;text-align:center;color:#94A3B8;font-size:13.5px}

.field{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}
.field label{font-size:12.5px;font-weight:600;color:#334155}
.field .hint{font-size:11.5px;color:#94A3B8;font-weight:400}
input[type=text],input[type=number],input[type=url],input[type=password],input[type=email],select,textarea{
  width:100%;padding:9px 12px;border-radius:8px;border:1.5px solid #E2E8F0;background:#FFFFFF;color:#0F172A;font:inherit;
}
input:focus,textarea:focus,select:focus{outline:none;border-color:#102A56}
textarea{resize:vertical;font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:14px}

.rep-row{display:flex;gap:8px;margin-bottom:8px;align-items:flex-start}
.rep-row input,.rep-row textarea{flex:1}
.rm-btn{flex:none;background:none;border:1.5px solid #F3B7AC;color:#AF3728;border-radius:6px;padding:8px 10px;cursor:pointer;font-size:12px;font:inherit;margin-top:8px}
.add-btn{background:none;border:1.5px dashed #CBD5E1;color:#64748B;border-radius:8px;padding:8px 14px;cursor:pointer;font:inherit;font-size:12.5px}
.add-btn:hover{border-color:#102A56;color:#102A56}

.save-bar{position:sticky;bottom:0;background:#FFFFFF;border-top:1px solid #E2E8F0;padding:14px 28px;display:flex;gap:10px;justify-content:flex-end;margin:0 -28px}
.err{background:#FDECEA;color:#AF3728;border-radius:8px;padding:10px 12px;font-size:13px;margin-bottom:16px}
.ok-msg{background:#E4F5EB;color:#1E7A4C;border-radius:8px;padding:10px 12px;font-size:13px;margin-bottom:16px}

.subj-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px}
.subj-tile{background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;padding:18px 20px;text-decoration:none;color:inherit;display:block;transition:box-shadow .15s ease,transform .15s ease}
.subj-tile:hover{box-shadow:0 10px 24px -12px rgba(16,42,86,.18);transform:translateY(-2px);border-color:#C7D5E8}
.subj-tile h3{font-size:15px;margin:0 0 4px 0;color:#0F172A}
.subj-tile .subj-inst{font-size:12.5px;color:#102A56;font-weight:600;margin-bottom:8px}
.subj-tile .subj-count{font-size:12px;color:#94A3B8}

@media (max-width: 768px) {
  .admin-shell { flex-direction: column; }
  .admin-sidebar { width: 100%; height: auto; position: static; border-right: none; border-bottom: 1px solid #E2E8F0; }
  .admin-brand { padding: 14px 16px; }
  .admin-nav { flex-direction: row; overflow-x: auto; padding: 8px 12px; gap: 6px; -webkit-overflow-scrolling: touch; }
  .admin-nav a { white-space: nowrap; padding: 8px 12px; font-size: 13px; }
  .admin-logout { display: none; }
  .admin-topbar { padding: 14px 16px; }
  .admin-content { padding: 16px 16px 40px; }
  .row { grid-template-columns: 1fr; }
  table { display: block; overflow-x: auto; -webkit-overflow-scrolling: touch; }
}
</style>
</head>
<body>
<div class="admin-shell">
  <aside class="admin-sidebar">
    <div class="admin-brand">
      <span class="admin-brand-mark">Admin</span>
      <span class="admin-brand-sub">MCEN2003 Machine Dynamics</span>
    </div>
    <nav class="admin-nav">
      <a href="/admin/index.php" class="${activeTab === 'students' ? 'active' : ''}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="17" height="17" style="width:17px;height:17px;max-width:17px;max-height:17px;"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
        Students
      </a>
      <a href="/admin/messages.php" class="${activeTab === 'messages' ? 'active' : ''}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="17" height="17" style="width:17px;height:17px;max-width:17px;max-height:17px;"><path d="M22 17a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10z"/><polyline points="22,7 12,13 2,7"/></svg>
        Contact Messages
      </a>
      <a href="/admin/subjects.php" class="${activeTab === 'subjects' ? 'active' : ''}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="17" height="17" style="width:17px;height:17px;max-width:17px;max-height:17px;"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>
        Subjects
      </a>
      <a href="/admin/formula_sheet.php" class="${activeTab === 'formula' ? 'active' : ''}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="17" height="17" style="width:17px;height:17px;max-width:17px;max-height:17px;"><path d="M3 2h10v12H3z"/><path d="M5.2 5h5.6M5.2 8h5.6M5.2 11h3.2"/></svg>
        Formula Sheet
      </a>
    </nav>
    <a class="admin-logout" href="/index.html">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="17" height="17" style="width:17px;height:17px;max-width:17px;max-height:17px;"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg>
      Logout
    </a>
  </aside>
  <div class="admin-main">
    <header class="admin-topbar">
      <div>
        <h1>${title}</h1>
      </div>
    </header>
    <main class="admin-content">
      ${DB_MODE === 'temporary' ? '<div class="err"><strong>Database is temporary.</strong> TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are not set in Vercel, so students, names and answers are lost whenever the server restarts. See DEPLOY.md.</div>' : ''}
      ${contentHtml}
    </main>
  </div>
</div>
</body>
</html>`;
}

// Admin Panel Routes

// 1. Students List
app.get(['/admin', '/admin/index.php'], (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const allSubjects = db.prepare('SELECT id, name FROM subjects ORDER BY sort_order ASC, id ASC').all();
  const subjFilter = parseInt(req.query.subject, 10) || 0;
  const users = db.prepare(`
    SELECT u.id, u.name, u.email, u.student_id, u.created_at,
      (SELECT GROUP_CONCAT(s.name, ', ') FROM enrollments e JOIN subjects s ON s.id = e.subject_id WHERE e.user_id = u.id) AS subjects,
      (SELECT MAX(created_at) FROM student_activity a WHERE a.user_id = u.id) AS last_active,
      (SELECT COUNT(*) FROM student_activity a WHERE a.user_id = u.id AND a.kind = 'answer') AS answers,
      (SELECT COUNT(*) FROM student_activity a WHERE a.user_id = u.id AND a.kind = 'answer' AND a.result = 'correct') AS correct,
      (SELECT COUNT(DISTINCT a.tutorial_id || '/' || a.question_key) FROM student_activity a WHERE a.user_id = u.id AND a.kind = 'answer') AS questions
    FROM users u
    WHERE ? = 0 OR EXISTS (SELECT 1 FROM enrollments e WHERE e.user_id = u.id AND e.subject_id = ?)
    ORDER BY COALESCE(last_active, u.created_at) DESC, u.id DESC`).all(subjFilter, subjFilter);

  let tableRows = users.map(u => `
    <tr>
      <td><a class="stu-link" href="/admin/student.php?id=${u.id}"><strong>${escapeHtml(u.student_id || u.email)}</strong></a></td>
      <td><a class="stu-link" href="/admin/student.php?id=${u.id}">${escapeHtml(u.name)}</a></td>
      <td>${u.subjects ? escapeHtml(u.subjects) : '<span style="color:#94A3B8">—</span>'}</td>
      <td>${u.questions}</td>
      <td>${u.answers ? `${u.correct} / ${u.answers} correct` : '<span style="color:#94A3B8">none yet</span>'}</td>
      <td>${escapeHtml(u.last_active || '—')}</td>
      <td>${escapeHtml(u.created_at)}</td>
      <td class="row-actions">
        <a class="btn btn-outline btn-sm" href="/admin/student.php?id=${u.id}">View activity</a>
        <form method="post" action="/admin/delete-student" onsubmit="return confirm('Delete this student and all of their activity?');">
          <input type="hidden" name="delete_id" value="${u.id}">
          <button type="submit" style="color:#DC2626; background:transparent; border:1px solid #FCA5A5; padding:4px 8px; border-radius:4px; cursor:pointer;">Delete</button>
        </form>
      </td>
    </tr>
  `).join('');

  const bodyHtml = `
    <div class="toolbar">
      <span class="meta">${users.length} ${subjFilter ? 'student' + (users.length === 1 ? '' : 's') + ' in this subject' : 'registered student' + (users.length === 1 ? '' : 's')}</span>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <form method="get" action="/admin/index.php" style="margin:0;">
          <select name="subject" onchange="this.form.submit()" style="padding:6px 10px; border:1px solid #CBD5E1; border-radius:4px;">
            <option value="">All subjects</option>
            ${allSubjects.map(s => `<option value="${s.id}"${s.id === subjFilter ? ' selected' : ''}>${escapeHtml(s.name)}</option>`).join('')}
          </select>
        </form>
        <input type="text" id="search" placeholder="Search Student ID or name&hellip;" style="max-width:260px; padding:6px 10px; border:1px solid #CBD5E1; border-radius:4px;">
      </div>
    </div>
    ${users.length === 0 ? `<div class="empty">${subjFilter ? 'No students in this subject yet.' : 'No students have signed up yet.'}</div>` : `
      <table id="userTable" style="width:100%; border-collapse:collapse; margin-top:16px;">
        <thead>
          <tr style="text-align:left; border-bottom:2px solid #E2E8F0; padding:10px;"><th>Student ID</th><th>Name</th><th>Subject</th><th>Questions tried</th><th>Answers checked</th><th>Last active</th><th>Registered</th><th></th></tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    `}
    <script>
      document.getElementById('search') && document.getElementById('search').addEventListener('input', function (e) {
        var q = e.target.value.trim().toLowerCase();
        document.querySelectorAll('#userTable tbody tr').forEach(function (row) {
          row.style.display = row.textContent.toLowerCase().indexOf(q) !== -1 ? '' : 'none';
        });
      });
    </script>
  `;

  res.send(renderAdminLayout('Students', 'students', bodyHtml));
});

app.post('/admin/delete-student', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');
  const deleteId = parseInt(req.body.delete_id, 10);
  if (deleteId) {
    db.prepare('DELETE FROM student_activity WHERE user_id = ?').run(deleteId);
    db.prepare('DELETE FROM enrollments WHERE user_id = ?').run(deleteId);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND is_admin = 0').run(deleteId);
    db.prepare('DELETE FROM users WHERE id = ?').run(deleteId);
  }
  res.redirect('/admin/index.php');
});

// 1b. One student's activity: latest answer for every question part, then the full timeline.
app.get('/admin/student.php', (req, res) => {
  const admin = getSessionUser(req);
  if (!admin || !admin.is_admin) return res.redirect('/login.html');
  const id = parseInt(req.query.id, 10);
  const stu = id ? db.prepare('SELECT id, name, email, student_id, created_at FROM users WHERE id = ?').get(id) : null;
  if (!stu) return res.status(404).send(renderAdminLayout('Student not found', 'students', '<p><a href="/admin/index.php">&larr; Back to students</a></p><div class="empty">This student does not exist.</div>'));

  const tutTitles = {};
  db.prepare('SELECT id, title FROM tutorials').all().forEach(t => { tutTitles[String(t.id)] = t.title; });
  const tutName = (tid) => tutTitles[String(tid)] || (tid ? 'Tutorial ' + tid : 'Tutorial');

  const stats = db.prepare(`SELECT
      SUM(kind IN ('login','signup')) AS logins,
      SUM(kind = 'answer') AS answers,
      SUM(kind = 'answer' AND result = 'correct') AS correct,
      MAX(created_at) AS last_active
    FROM student_activity WHERE user_id = ?`).get(id);

  const latest = db.prepare(`
    SELECT a.*, g.cnt,
      (SELECT f.result FROM student_activity f WHERE f.user_id = a.user_id AND f.kind = 'answer' AND f.first_try = 1
         AND f.tutorial_id IS a.tutorial_id AND f.question_key IS a.question_key AND f.part_index IS a.part_index
       ORDER BY f.id LIMIT 1) AS first_result
    FROM student_activity a
    JOIN (SELECT MAX(id) AS mid, COUNT(*) AS cnt
          FROM student_activity WHERE user_id = ? AND kind = 'answer'
          GROUP BY tutorial_id, question_key, part_index) g ON a.id = g.mid
    ORDER BY a.tutorial_id, a.question_code, a.part_index`).all(id);

  const pill = (r) => r === 'correct'
    ? '<span class="pill pill-ok">Correct</span>'
    : r === 'wrong' ? '<span class="pill pill-bad">Wrong</span>' : '<span style="color:#94A3B8">—</span>';

  // Group latest answers by tutorial → question.
  const groups = [];
  const byKey = {};
  for (const r of latest) {
    const k = r.tutorial_id + '|' + r.question_key;
    if (!byKey[k]) { byKey[k] = { tutorial_id: r.tutorial_id, code: r.question_code, title: r.question_title, rows: [] }; groups.push(byKey[k]); }
    byKey[k].rows.push(r);
  }
  const answersHtml = groups.length === 0
    ? '<div class="empty">This student has not checked any answers yet.</div>'
    : groups.map(g => {
        const done = g.rows.filter(r => r.result === 'correct').length;
        return `
        <div class="card" style="margin-bottom:16px;">
          <div style="display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:10px;">
            <div><span class="code-chip">${escapeHtml(g.code || g.title || '')}</span> <strong>${escapeHtml(g.title || '')}</strong>
              <div class="meta" style="margin-top:4px;">${escapeHtml(tutName(g.tutorial_id))}</div></div>
            <div class="meta">${done} of ${g.rows.length} part${g.rows.length === 1 ? '' : 's'} correct now</div>
          </div>
          <table style="width:100%; border-collapse:collapse;">
            <thead><tr style="text-align:left;"><th>Part</th><th>Latest answer</th><th>Result</th><th>First try</th><th>Attempts</th><th>When</th></tr></thead>
            <tbody>${g.rows.map(r => `
              <tr>
                <td>${escapeHtml(r.part_label || ('Part ' + ((r.part_index ?? 0) + 1)))}</td>
                <td><code>${escapeHtml(r.answer)}</code></td>
                <td>${pill(r.result)}</td>
                <td>${pill(r.first_result)}</td>
                <td>${r.cnt}</td>
                <td>${escapeHtml(r.created_at)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>`;
      }).join('');

  const events = db.prepare('SELECT * FROM student_activity WHERE user_id = ? ORDER BY id DESC LIMIT 300').all(id);
  const evText = (e) => {
    if (e.kind === 'signup') return 'Signed up with Student ID';
    if (e.kind === 'login') return 'Logged in' + (e.question_title ? ' &middot; ' + escapeHtml(e.question_title) : '');
    if (e.kind === 'answer') return `${escapeHtml(e.question_code || '')} ${escapeHtml(e.part_label || '')} &rarr; <code>${escapeHtml(e.answer)}</code> ${pill(e.result)}`;
    return escapeHtml(e.kind);
  };
  const timelineHtml = events.length === 0
    ? '<div class="empty">No activity yet.</div>'
    : `<table style="width:100%; border-collapse:collapse;">
        <thead><tr style="text-align:left;"><th style="width:170px;">Time</th><th>Activity</th></tr></thead>
        <tbody>${events.map(e => `<tr><td class="meta">${escapeHtml(e.created_at)}</td><td>${evText(e)}</td></tr>`).join('')}</tbody>
      </table>`;

  const pct = stats.answers ? Math.round((stats.correct / stats.answers) * 100) : 0;
  const bodyHtml = `
    <p style="margin:0 0 16px;"><a href="/admin/index.php" class="stu-link">&larr; All students</a></p>
    <div class="stat-grid">
      <div class="card stat"><div class="meta">Student ID</div><div class="stat-v">${escapeHtml(stu.student_id || stu.email)}</div></div>
      <div class="card stat"><div class="meta">Name</div><div class="stat-v">${escapeHtml(stu.name)}</div></div>
      <div class="card stat"><div class="meta">Answers checked</div><div class="stat-v">${stats.answers || 0} <small class="meta">(${pct}% correct)</small></div></div>
      <div class="card stat"><div class="meta">Logins</div><div class="stat-v">${stats.logins || 0}</div></div>
      <div class="card stat"><div class="meta">Last active</div><div class="stat-v" style="font-size:14px;">${escapeHtml(stats.last_active || '—')}</div></div>
      <div class="card stat"><div class="meta">Registered</div><div class="stat-v" style="font-size:14px;">${escapeHtml(stu.created_at)}</div></div>
      <div class="card stat"><div class="meta">Subjects</div><div class="stat-v" style="font-size:14px;">${escapeHtml(db.prepare('SELECT GROUP_CONCAT(s.name, \', \') AS n FROM enrollments e JOIN subjects s ON s.id = e.subject_id WHERE e.user_id = ?').get(id).n || '—')}</div></div>
    </div>
    <h2 class="sec-h">Question answers</h2>
    ${answersHtml}
    <h2 class="sec-h">Activity timeline</h2>
    <div class="card">${timelineHtml}</div>
  `;
  res.send(renderAdminLayout(stu.name + ' — Student activity', 'students', bodyHtml));
});

// 2. Contact Messages List
app.get('/admin/messages.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const messages = db.prepare('SELECT id, type, name, email, phone, message, is_read, created_at FROM contact_messages ORDER BY created_at DESC').all();

  let tableRows = messages.map(m => `
    <tr style="${m.is_read ? 'opacity: 0.75;' : 'font-weight: 600; background: rgba(16, 42, 86, 0.02);'}">
      <td>
        <span class="badge" style="background: ${m.is_read ? '#F1F5F9; color:#64748B' : '#E0EEF3; color:#0F5F7D'}; font-size: 11px; padding: 3px 8px; border-radius: 12px; display: inline-block;">
          ${m.is_read ? 'Read' : 'New'}
        </span>
      </td>
      <td>
        <span class="badge" style="background: #EEF2FF; color: #102A56; font-size: 11px; padding: 3px 8px; border-radius: 12px; display: inline-block;">
          ${m.type || 'General Inquiry'}
        </span>
      </td>
      <td>
        <strong>${m.name}</strong><br>
        <small style="color: #475569;"><a href="mailto:${m.email}">${m.email}</a></small><br>
        <small style="color: #64748B;"><a href="tel:${m.phone}">${m.phone}</a></small>
      </td>
      <td style="max-width: 320px; white-space: pre-wrap; font-weight: normal; font-size: 13.5px; line-height: 1.5; color: #334155;">
        ${m.message}
      </td>
      <td style="font-size: 12px; color: #64748B; white-space: nowrap;">
        ${m.created_at}
      </td>
      <td class="row-actions">
        <form method="post" action="/admin/toggle-read" style="display:inline-block; margin-right: 4px;">
          <input type="hidden" name="toggle_read_id" value="${m.id}">
          <button type="submit" style="background: transparent; border: 1px solid #CBD5E1; border-radius: 4px; padding: 4px 8px; font-size: 12px; cursor: pointer;">
            ${m.is_read ? 'Unread' : 'Mark Read'}
          </button>
        </form>
        <form method="post" action="/admin/delete-message" style="display:inline-block;" onsubmit="return confirm('Delete this message?');">
          <input type="hidden" name="delete_id" value="${m.id}">
          <button type="submit" style="color: #DC2626; background: transparent; border: 1px solid #FCA5A5; border-radius: 4px; padding: 4px 8px; font-size: 12px; cursor: pointer;">Delete</button>
        </form>
      </td>
    </tr>
  `).join('');

  const bodyHtml = `
    <div class="toolbar" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
      <span class="meta" style="font-weight:600; font-size:14px;">${messages.length} contact message${messages.length === 1 ? '' : 's'}</span>
      <input type="text" id="searchMsg" placeholder="Search name, email, phone, message&hellip;" style="max-width:280px; padding:6px 10px; border:1px solid #CBD5E1; border-radius:4px;">
    </div>
    ${messages.length === 0 ? '<div class="empty">No contact messages received yet.</div>' : `
      <table id="msgTable" style="width:100%; border-collapse:collapse;">
        <thead>
          <tr style="text-align:left; border-bottom:2px solid #E2E8F0; font-size:13px; color:#475569;">
            <th style="padding:10px;">Status</th>
            <th style="padding:10px;">Type</th>
            <th style="padding:10px;">Sender Details</th>
            <th style="padding:10px;">Message</th>
            <th style="padding:10px;">Received</th>
            <th style="padding:10px;">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    `}
    <script>
      document.getElementById('searchMsg') && document.getElementById('searchMsg').addEventListener('input', function (e) {
        var q = e.target.value.trim().toLowerCase();
        document.querySelectorAll('#msgTable tbody tr').forEach(function (row) {
          row.style.display = row.textContent.toLowerCase().indexOf(q) !== -1 ? '' : 'none';
        });
      });
    </script>
  `;

  res.send(renderAdminLayout('Contact Messages', 'messages', bodyHtml));
});

app.post('/admin/toggle-read', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');
  const msgId = parseInt(req.body.toggle_read_id, 10);
  if (msgId) {
    db.prepare('UPDATE contact_messages SET is_read = CASE WHEN is_read = 1 THEN 0 ELSE 1 END WHERE id = ?').run(msgId);
  }
  res.redirect('/admin/messages.php');
});

app.post('/admin/delete-message', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');
  const msgId = parseInt(req.body.delete_id, 10);
  if (msgId) {
    db.prepare('DELETE FROM contact_messages WHERE id = ?').run(msgId);
  }
  res.redirect('/admin/messages.php');
});

app.get('/admin/subjects.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const subjects = db.prepare(`
    SELECT s.*, 
           (SELECT COUNT(*) FROM tutorials t WHERE t.subject_id = s.id) AS tutorial_count,
           (SELECT COUNT(*) FROM questions q JOIN tutorials t ON q.tutorial_id = t.id WHERE t.subject_id = s.id) AS question_count,
           (SELECT COUNT(*) FROM videos v JOIN tutorials t ON v.tutorial_id = t.id WHERE t.subject_id = s.id) AS video_count,
           (SELECT COUNT(*) FROM pdfs p JOIN tutorials t ON p.tutorial_id = t.id WHERE t.subject_id = s.id) AS pdf_count,
           (SELECT COUNT(*) FROM notes n JOIN tutorials t ON n.tutorial_id = t.id WHERE t.subject_id = s.id) AS note_count
    FROM subjects s ORDER BY s.sort_order ASC, s.id ASC
  `).all();

  let cardsHtml = subjects.map(s => `
    <div onclick="window.location.href='/admin/tutorials.php?subject_id=${s.id}'" 
         style="background:#fff; border:1.5px solid #E2E8F0; border-radius:12px; padding:22px; cursor:pointer; transition:all 0.2s ease; display:flex; flex-direction:column; justify-content:space-between; box-shadow:0 2px 10px rgba(0,0,0,0.03);"
         onmouseover="this.style.borderColor='#3B82F6'; this.style.transform='translateY(-3px)'; this.style.boxShadow='0 8px 24px rgba(59,130,246,0.12)';"
         onmouseout="this.style.borderColor='#E2E8F0'; this.style.transform='none'; this.style.boxShadow='0 2px 10px rgba(0,0,0,0.03)';">
      <div>
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
          <span style="font-size:11px; font-weight:700; background:#EFF6FF; color:#1D4ED8; padding:3px 9px; border-radius:12px; text-transform:uppercase; letter-spacing:0.04em;">
            ${s.institution || 'Subject'}
          </span>
          <span style="font-size:12px; font-weight:700; background:#F1F5F9; color:#475569; padding:3px 9px; border-radius:12px;">
            ${s.tutorial_count} Tutorial${s.tutorial_count === 1 ? '' : 's'}
          </span>
        </div>

        <h3 style="margin:8px 0 6px 0; font-size:18px; font-weight:700; color:#0F172A; line-height:1.3;">${s.name}</h3>
        
        ${s.description ? `
          <p style="margin:0 0 16px 0; font-size:13px; color:#64748B; line-height:1.5; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;">
            ${s.description}
          </p>
        ` : `<p style="margin:0 0 16px 0; font-size:13px; color:#94A3B8; font-style:italic;">No description added.</p>`}

        <div style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:18px;">
          <span style="font-size:11.5px; background:#F8FAFC; border:1px solid #E2E8F0; color:#334155; padding:3px 8px; border-radius:6px;">Questions: <strong>${s.question_count || 0}</strong></span>
          <span style="font-size:11.5px; background:#F8FAFC; border:1px solid #E2E8F0; color:#334155; padding:3px 8px; border-radius:6px;">Videos: <strong>${s.video_count || 0}</strong></span>
          <span style="font-size:11.5px; background:#F8FAFC; border:1px solid #E2E8F0; color:#334155; padding:3px 8px; border-radius:6px;">PDFs: <strong>${s.pdf_count || 0}</strong></span>
          <span style="font-size:11.5px; background:#F8FAFC; border:1px solid #E2E8F0; color:#334155; padding:3px 8px; border-radius:6px;">Notes: <strong>${s.note_count || 0}</strong></span>
        </div>
      </div>

      <div style="padding-top:14px; border-top:1px solid #F1F5F9; display:flex; justify-content:space-between; align-items:center;" onclick="event.stopPropagation();">
        <a href="/admin/tutorial_form.php?subject_id=${s.id}" class="btn btn-primary" style="padding:6px 12px; font-size:12px; border-radius:6px; background:#102A56; color:#fff; text-decoration:none; font-weight:600;">+ Add Tutorial</a>
        
        <div style="display:flex; align-items:center; gap:10px;">
          <a href="/admin/tutorials.php?subject_id=${s.id}" style="color:#2563EB; font-weight:600; font-size:12.5px; text-decoration:none;">Open Tutorials &rarr;</a>
          <a href="/admin/subject_form.php?id=${s.id}" style="color:#64748B; font-size:12.5px; text-decoration:none; font-weight:500;">Edit</a>
          <form method="post" action="/admin/subject_delete.php" style="display:inline; margin:0;" onsubmit="return confirm('Delete ${s.name} and all its content?');">
            <input type="hidden" name="id" value="${s.id}">
            <button type="submit" style="color:#EF4444; background:transparent; border:none; cursor:pointer; font-size:12.5px; font-weight:500; padding:0;">Delete</button>
          </form>
        </div>
      </div>
    </div>
  `).join('');

  const bodyHtml = `
    <div class="toolbar" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
      <div>
        <h2 style="margin:0; font-size:18px; color:#1E293B; font-weight:700;">Subjects Overview</h2>
        <span class="meta" style="color:#64748B; font-size:13px;">${subjects.length} subject${subjects.length === 1 ? '' : 's'} active on website</span>
      </div>
      <a href="/admin/subject_form.php" class="btn btn-primary" style="background:#102A56; color:#fff; padding:9px 18px; border-radius:8px; text-decoration:none; font-weight:600; font-size:13.5px;">+ New Subject</a>
    </div>
    ${subjects.length === 0 ? '<div class="empty" style="background:#fff; padding:40px; text-align:center; border-radius:12px; border:1px solid #E2E8F0; color:#64748B;">No subjects yet — click "+ New Subject" to create one.</div>' : `
      <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 20px;">
        ${cardsHtml}
      </div>
    `}
  `;

  res.send(renderAdminLayout('Subjects', 'subjects', bodyHtml));
});

app.get('/admin/subject_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const id = parseInt(req.query.id, 10) || 0;
  let s = null;
  if (id) {
    s = db.prepare('SELECT * FROM subjects WHERE id = ?').get(id);
  }

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/subjects.php" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to subjects</a></div>
    <form method="post" action="/admin/subject_form.php${id ? '?id=' + id : ''}" style="max-width:600px;">
      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <div class="field" style="margin-bottom:14px;">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Name *</label>
          <input type="text" name="name" value="${s ? s.name : ''}" placeholder="e.g. MCEN2003 Machine Dynamics" required style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:14px;">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Institution</label>
          <input type="text" name="institution" value="${s && s.institution ? s.institution : ''}" placeholder="e.g. Curtin University" style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:14px;">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Description</label>
          <textarea name="description" rows="3" style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">${s && s.description ? s.description : ''}</textarea>
        </div>
      </div>
      <div class="save-bar" style="display:flex; gap:10px;">
        <a href="/admin/subjects.php" class="btn btn-outline" style="padding:10px 16px; border:1px solid #CBD5E1; border-radius:6px; text-decoration:none; color:#334155;">Cancel</a>
        <button type="submit" class="btn btn-primary" style="background:#102A56; color:#fff; border:none; padding:10px 20px; border-radius:6px; font-weight:600; cursor:pointer;">${s ? 'Save changes' : 'Create subject'}</button>
      </div>
    </form>
  `;

  res.send(renderAdminLayout(s ? 'Edit Subject' : 'New Subject', 'subjects', bodyHtml));
});

app.post('/admin/subject_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const id = parseInt(req.query.id, 10) || 0;
  const name = (req.body.name || '').trim();
  const institution = (req.body.institution || '').trim();
  const description = (req.body.description || '').trim();

  if (!name) return res.redirect('/admin/subjects.php');

  if (id) {
    db.prepare('UPDATE subjects SET name = ?, institution = ?, description = ? WHERE id = ?').run(name, institution || null, description || null, id);
    res.redirect('/admin/subjects.php');
  } else {
    let slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'subject';
    let check = db.prepare('SELECT id FROM subjects WHERE slug = ?').get(slug);
    let counter = 1;
    let baseSlug = slug;
    while (check) {
      counter++;
      slug = baseSlug + '-' + counter;
      check = db.prepare('SELECT id FROM subjects WHERE slug = ?').get(slug);
    }
    const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM subjects').get().m;
    const info = db.prepare('INSERT INTO subjects (slug, name, institution, description, sort_order) VALUES (?, ?, ?, ?, ?)').run(slug, name, institution || null, description || null, maxOrder + 10);
    const newId = info.lastInsertRowid;
    res.redirect(`/admin/tutorial_form.php?subject_id=${newId}&created_subject=1`);
  }
});

app.post('/admin/subject_delete.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');
  const id = parseInt(req.body.id, 10);
  if (id) {
    const tuts = db.prepare('SELECT id FROM tutorials WHERE subject_id = ?').all(id);
    for (const t of tuts) {
      for (const tbl of ['questions', 'videos', 'pdfs', 'slides', 'notes']) {
        db.prepare(`DELETE FROM ${tbl} WHERE tutorial_id = ?`).run(t.id);
      }
      db.prepare('DELETE FROM content_blocks WHERE block_key = ?').run('formula_sheet_t' + t.id);
    }
    db.prepare('DELETE FROM tutorials WHERE subject_id = ?').run(id);
    db.prepare('DELETE FROM subjects WHERE id = ?').run(id);
  }
  res.redirect('/admin/subjects.php');
});

// 4. Formula Sheet Editor
app.get('/admin/formula_sheet.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const subjects = db.prepare('SELECT id, name FROM subjects ORDER BY sort_order ASC, id ASC').all();
  const subjectId = parseInt(req.query.subject_id, 10) || (subjects[0] ? subjects[0].id : 0);

  let tutorials = [];
  if (subjectId) {
    tutorials = db.prepare('SELECT id, title FROM tutorials WHERE subject_id = ? ORDER BY sort_order ASC, id ASC').all(subjectId);
  }
  const tutorialId = parseInt(req.query.tutorial_id, 10) || (tutorials[0] ? tutorials[0].id : 0);

  const blockKey = tutorialId ? 'formula_sheet_t' + tutorialId : 'formula_sheet';
  let row = db.prepare('SELECT value_json FROM content_blocks WHERE block_key = ?').get(blockKey);
  if (!row && tutorialId) {
    row = db.prepare('SELECT value_json FROM content_blocks WHERE block_key = ?').get('formula_sheet');
  }

  const sheet = row ? JSON.parse(row.value_json) : { heading: '', subheading: '', boxes: [] };
  if (!sheet.boxes || !sheet.boxes.length) {
    sheet.boxes = [{ title: '', items: [''] }];
  }

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  const subjectOptionsHtml = subjects.map(s => `<option value="${s.id}" ${s.id == subjectId ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('');
  const tutorialOptionsHtml = tutorials.length > 0
    ? tutorials.map(t => `<option value="${t.id}" ${t.id == tutorialId ? 'selected' : ''}>${escapeHtml(t.title)}</option>`).join('')
    : '<option value="0">No tutorials found</option>';

  let boxHtml = sheet.boxes.map((b, i) => `
    <div class="card" style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:16px; margin-bottom:14px;">
      <div class="field" style="margin-bottom:10px;">
        <label style="display:block; font-size:12px; font-weight:600; margin-bottom:4px;">Box title</label>
        <input type="text" name="box_title[]" value="${escapeHtml(b.title || '')}" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;">
      </div>
      <div class="field" style="margin-bottom:10px;">
        <label style="display:block; font-size:12px; font-weight:600; margin-bottom:4px;">Items (one per line, HTML allowed)</label>
        <textarea name="box_items[]" rows="5" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;">${escapeHtml((b.items || []).join('\n'))}</textarea>
      </div>
      <button type="button" class="rm-btn" onclick="this.closest('.card').remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:4px 10px; border-radius:4px; cursor:pointer; font-size:12px;">Remove box</button>
    </div>
  `).join('');

  const isSaved = req.query.saved === '1';

  const bodyHtml = `
    <div class="card" style="background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 12px; padding: 18px 22px; margin-bottom: 20px;">
      <form method="get" action="/admin/formula_sheet.php" id="selectForm" style="display: flex; gap: 16px; align-items: center; flex-wrap: wrap;">
        <div style="flex: 1; min-width: 220px;">
          <label style="display: block; font-size: 12px; font-weight: 700; color: #475569; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.04em;">Select Subject</label>
          <select name="subject_id" onchange="document.getElementById('selectForm').submit()" style="width: 100%; padding: 10px 12px; border-radius: 8px; border: 1.5px solid #CBD5E1; font-weight: 600; color: #102A56;">
            ${subjectOptionsHtml}
          </select>
        </div>

        <div style="flex: 1; min-width: 220px;">
          <label style="display: block; font-size: 12px; font-weight: 700; color: #475569; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.04em;">Select Tutorial</label>
          <select name="tutorial_id" onchange="document.getElementById('selectForm').submit()" style="width: 100%; padding: 10px 12px; border-radius: 8px; border: 1.5px solid #CBD5E1; font-weight: 600; color: #102A56;">
            ${tutorialOptionsHtml}
          </select>
        </div>
      </form>
    </div>

    <form method="post" action="/admin/formula_sheet.php" id="fsForm">
      <input type="hidden" name="subject_id" value="${subjectId}">
      <input type="hidden" name="tutorial_id" value="${tutorialId}">

      ${isSaved ? '<div class="ok-msg" style="background:#ECFDF5; color:#065F46; border:1px solid #A7F3D0; padding:10px; border-radius:6px; margin-bottom:16px;">Saved — changes are live on this tutorial workbook now.</div>' : ''}

      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <div class="field" style="margin-bottom:14px;">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Heading</label>
          <input type="text" name="heading" value="${escapeHtml(sheet.heading || '')}" style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">
        </div>
        <div class="field">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Subheading</label>
          <input type="text" name="subheading" value="${escapeHtml(sheet.subheading || '')}" style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">
        </div>
      </div>

      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <h2 style="font-size:16px; margin:0 0 8px 0; color:#0F172A;">Boxes</h2>
        <p class="hint" style="font-size:13px; color:#64748B; margin:0 0 16px 0;">Each box is one column on the formula sheet. Box title and items both support HTML — one item per line.</p>
        <div id="boxRows">
          ${boxHtml}
        </div>
        <button type="button" class="add-btn" onclick="addBox()" style="background:none; border:1.5px dashed #CBD5E1; color:#102A56; padding:8px 14px; border-radius:6px; cursor:pointer; font-weight:600; font-size:13px;">+ Add box</button>
      </div>

      <div class="save-bar" style="margin-top:20px;">
        <button type="submit" class="btn btn-primary" style="background:#102A56; color:#fff; border:none; padding:10px 24px; border-radius:6px; font-weight:600; cursor:pointer;">Save changes for this Tutorial</button>
      </div>
    </form>
    <script>
    function addBox(){
      var div = document.createElement('div');
      div.className = 'card';
      div.style.cssText = 'background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:16px; margin-bottom:14px;';
      div.innerHTML = '<div class="field" style="margin-bottom:10px;"><label style="display:block; font-size:12px; font-weight:600; margin-bottom:4px;">Box title</label><input type="text" name="box_title[]" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;"></div>' +
        '<div class="field" style="margin-bottom:10px;"><label style="display:block; font-size:12px; font-weight:600; margin-bottom:4px;">Items (one per line, HTML allowed)</label><textarea name="box_items[]" rows="5" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;"></textarea></div>' +
        '<button type="button" class="rm-btn" onclick="this.closest(\'.card\').remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:4px 10px; border-radius:4px; cursor:pointer; font-size:12px;">Remove box</button>';
      document.getElementById('boxRows').appendChild(div);
    }
    </script>
  `;

  res.send(renderAdminLayout('Formula Sheet', 'formula', bodyHtml));
});

app.post('/admin/formula_sheet.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const subId = parseInt(req.body.subject_id, 10) || 0;
  const tutId = parseInt(req.body.tutorial_id, 10) || 0;
  const heading = (req.body.heading || '').trim();
  const subheading = (req.body.subheading || '').trim();
  const boxTitles = Array.isArray(req.body.box_title) ? req.body.box_title : (req.body.box_title ? [req.body.box_title] : []);
  const boxItems = Array.isArray(req.body.box_items) ? req.body.box_items : (req.body.box_items ? [req.body.box_items] : []);

  const boxes = [];
  boxTitles.forEach((t, i) => {
    const title = (t || '').trim();
    const rawItems = (boxItems[i] || '').split('\n').map(x => x.trim()).filter(x => x !== '');
    if (title || rawItems.length) {
      boxes.push({ title, items: rawItems });
    }
  });

  const valueJson = JSON.stringify({ heading, subheading, boxes });
  const saveKey = tutId ? 'formula_sheet_t' + tutId : 'formula_sheet';

  db.prepare(`
    INSERT INTO content_blocks (block_key, value_json) VALUES (?, ?)
    ON CONFLICT(block_key) DO UPDATE SET value_json = excluded.value_json
  `).run(saveKey, valueJson);

  res.redirect(`/admin/formula_sheet.php?subject_id=${subId}&tutorial_id=${tutId}&saved=1`);
});

// 5. Tutorials List & Management
app.get('/admin/tutorials.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const subjectId = parseInt(req.query.subject_id, 10) || 1;
  const subject = db.prepare('SELECT * FROM subjects WHERE id = ?').get(subjectId);
  if (!subject) return res.redirect('/admin/subjects.php');

  const tutorials = db.prepare(`
    SELECT t.*,
           (SELECT COUNT(*) FROM questions q WHERE q.tutorial_id = t.id) AS question_count,
           (SELECT COUNT(*) FROM videos v WHERE v.tutorial_id = t.id) AS video_count,
           (SELECT COUNT(*) FROM pdfs p WHERE p.tutorial_id = t.id) AS pdf_count,
           (SELECT COUNT(*) FROM slides sl WHERE sl.tutorial_id = t.id) AS slide_count,
           (SELECT COUNT(*) FROM notes n WHERE n.tutorial_id = t.id) AS note_count
    FROM tutorials t WHERE t.subject_id = ? ORDER BY t.sort_order ASC, t.id ASC
  `).all(subjectId);

  let tutorialsHtml = tutorials.map(t => `
    <div style="background:#fff; border:1.5px solid #E2E8F0; border-radius:12px; padding:20px; box-shadow:0 2px 8px rgba(0,0,0,0.03);">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
        <div>
          <h3 style="margin:0 0 4px 0; font-size:17px; font-weight:700; color:#0F172A;">${t.title}</h3>
          ${t.description ? `<p style="margin:0; font-size:13px; color:#64748B;">${t.description}</p>` : ''}
        </div>
        <div style="display:flex; gap:8px;">
          <a href="/admin/tutorial_form.php?subject_id=${subjectId}&id=${t.id}" class="btn btn-outline" style="padding:5px 12px; font-size:12.5px; border-radius:6px; border:1px solid #CBD5E1; text-decoration:none; color:#334155; font-weight:600;">Edit Title</a>
          <form method="post" action="/admin/tutorial_delete.php" style="display:inline; margin:0;" onsubmit="return confirm('Delete ${t.title} and all its content?');">
            <input type="hidden" name="id" value="${t.id}">
            <input type="hidden" name="subject_id" value="${subjectId}">
            <button type="submit" style="padding:5px 12px; font-size:12.5px; border-radius:6px; border:1px solid #FECACA; background:#FEF2F2; color:#DC2626; font-weight:600; cursor:pointer;">Delete</button>
          </form>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:12px; background:#F8FAFC; padding:14px; border-radius:10px; border:1px solid #F1F5F9;">
        <!-- 1. Questions -->
        <div style="background:#fff; border:1px solid #E2E8F0; padding:12px; border-radius:8px; display:flex; flex-direction:column; justify-content:space-between;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span style="font-weight:700; font-size:13px; color:#1E293B;">Questions</span>
            <span style="background:#EEF2FF; color:#4F46E5; font-weight:700; font-size:11.5px; padding:2px 8px; border-radius:12px;">${t.question_count}</span>
          </div>
          <div style="display:flex; gap:6px;">
            <a href="/admin/question_form.php?tutorial_id=${t.id}" style="flex:1; text-align:center; background:#4F46E5; color:#fff; padding:6px 8px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">+ Add Question</a>
            <a href="/admin/questions.php?tutorial_id=${t.id}" style="text-align:center; background:#F1F5F9; color:#334155; padding:6px 10px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">Manage</a>
          </div>
        </div>

        <!-- 2. Videos -->
        <div style="background:#fff; border:1px solid #E2E8F0; padding:12px; border-radius:8px; display:flex; flex-direction:column; justify-content:space-between;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span style="font-weight:700; font-size:13px; color:#1E293B;">Videos</span>
            <span style="background:#FEF3C7; color:#D97706; font-weight:700; font-size:11.5px; padding:2px 8px; border-radius:12px;">${t.video_count}</span>
          </div>
          <div style="display:flex; gap:6px;">
            <a href="/admin/video_form.php?tutorial_id=${t.id}" style="flex:1; text-align:center; background:#D97706; color:#fff; padding:6px 8px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">+ Add Video</a>
            <a href="/admin/videos.php?tutorial_id=${t.id}" style="text-align:center; background:#F1F5F9; color:#334155; padding:6px 10px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">Manage</a>
          </div>
        </div>

        <!-- 3. PDF Documents -->
        <div style="background:#fff; border:1px solid #E2E8F0; padding:12px; border-radius:8px; display:flex; flex-direction:column; justify-content:space-between;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span style="font-weight:700; font-size:13px; color:#1E293B;">PDF Documents</span>
            <span style="background:#ECFDF5; color:#059669; font-weight:700; font-size:11.5px; padding:2px 8px; border-radius:12px;">${t.pdf_count}</span>
          </div>
          <div style="display:flex; gap:6px;">
            <a href="/admin/pdf_form.php?tutorial_id=${t.id}" style="flex:1; text-align:center; background:#059669; color:#fff; padding:6px 8px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">+ Add PDF</a>
            <a href="/admin/pdfs.php?tutorial_id=${t.id}" style="text-align:center; background:#F1F5F9; color:#334155; padding:6px 10px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">Manage</a>
          </div>
        </div>

        <!-- 3b. Slides -->
        <div style="background:#fff; border:1px solid #E2E8F0; padding:12px; border-radius:8px; display:flex; flex-direction:column; justify-content:space-between;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span style="font-weight:700; font-size:13px; color:#1E293B;">Slides</span>
            <span style="background:#ECFEFF; color:#0891B2; font-weight:700; font-size:11.5px; padding:2px 8px; border-radius:12px;">${t.slide_count}</span>
          </div>
          <div style="display:flex; gap:6px;">
            <a href="/admin/slide_form.php?tutorial_id=${t.id}" style="flex:1; text-align:center; background:#0891B2; color:#fff; padding:6px 8px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">+ Add Slides</a>
            <a href="/admin/slides.php?tutorial_id=${t.id}" style="text-align:center; background:#F1F5F9; color:#334155; padding:6px 10px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">Manage</a>
          </div>
        </div>

        <!-- 4. Text Notes -->
        <div style="background:#fff; border:1px solid #E2E8F0; padding:12px; border-radius:8px; display:flex; flex-direction:column; justify-content:space-between;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span style="font-weight:700; font-size:13px; color:#1E293B;">Text / Notes</span>
            <span style="background:#F3E8FF; color:#7C3AED; font-weight:700; font-size:11.5px; padding:2px 8px; border-radius:12px;">${t.note_count}</span>
          </div>
          <div style="display:flex; gap:6px;">
            <a href="/admin/note_form.php?tutorial_id=${t.id}" style="flex:1; text-align:center; background:#7C3AED; color:#fff; padding:6px 8px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">+ Add Text Note</a>
            <a href="/admin/notes.php?tutorial_id=${t.id}" style="text-align:center; background:#F1F5F9; color:#334155; padding:6px 10px; border-radius:6px; font-size:11.5px; font-weight:600; text-decoration:none;">Manage</a>
          </div>
        </div>
      </div>
    </div>
  `).join('');

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/subjects.php" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to Subjects</a></div>
    <div class="toolbar" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
      <div>
        <h2 style="margin:0; font-size:18px; color:#1E293B; font-weight:700;">${subject.name} Tutorials</h2>
        <span class="meta" style="color:#64748B; font-size:13px;">${tutorials.length} tutorial${tutorials.length === 1 ? '' : 's'} active</span>
      </div>
      <a href="/admin/tutorial_form.php?subject_id=${subjectId}" class="btn btn-primary" style="background:#102A56; color:#fff; padding:9px 18px; border-radius:8px; text-decoration:none; font-weight:600; font-size:13.5px;">+ New Tutorial</a>
    </div>
    ${tutorials.length === 0 ? '<div class="empty" style="background:#fff; padding:40px; text-align:center; border-radius:12px; border:1px solid #E2E8F0; color:#64748B;">No tutorials for this subject yet.</div>' : `
      <div style="display:flex; flex-direction:column; gap:16px;">
        ${tutorialsHtml}
      </div>
    `}
  `;

  res.send(renderAdminLayout('Tutorials', 'subjects', bodyHtml));
});

app.get('/admin/tutorial_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const subjectId = parseInt(req.query.subject_id, 10) || 0;
  const subject = db.prepare('SELECT * FROM subjects WHERE id = ?').get(subjectId);
  if (!subject) return res.redirect('/admin/subjects.php');

  const id = parseInt(req.query.id, 10) || 0;
  let tut = null;
  if (id) {
    tut = db.prepare('SELECT * FROM tutorials WHERE id = ? AND subject_id = ?').get(id, subjectId);
  }

  const isCreatedSubject = req.query.created_subject === '1';

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/tutorials.php?subject_id=${subjectId}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to ${subject.name} tutorials</a></div>
    ${isCreatedSubject ? '<div class="ok-msg" style="background:#ECFDF5; color:#065F46; border:1px solid #A7F3D0; padding:12px 16px; border-radius:8px; margin-bottom:18px; font-weight:600;">Subject created successfully! Now create your first tutorial for <strong>' + subject.name + '</strong> below.</div>' : ''}
    <form method="post" action="/admin/tutorial_form.php?subject_id=${subjectId}${id ? '&id=' + id : ''}" style="max-width:600px;">
      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <div class="field" style="margin-bottom:14px;">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Title *</label>
          <input type="text" name="title" value="${tut ? tut.title : ''}" placeholder="e.g. Tutorial 1 — Kinematics" required style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:14px;">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Description (optional)</label>
          <textarea name="description" rows="3" style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">${tut && tut.description ? tut.description : ''}</textarea>
        </div>
      </div>
      <div class="save-bar" style="display:flex; gap:10px;">
        <a href="/admin/tutorials.php?subject_id=${subjectId}" class="btn btn-outline" style="padding:10px 16px; border:1px solid #CBD5E1; border-radius:6px; text-decoration:none; color:#334155;">Cancel</a>
        <button type="submit" class="btn btn-primary" style="background:#102A56; color:#fff; border:none; padding:10px 20px; border-radius:6px; font-weight:600; cursor:pointer;">${tut ? 'Save changes' : 'Create tutorial'}</button>
      </div>
    </form>
  `;

  res.send(renderAdminLayout(tut ? 'Edit Tutorial' : 'New Tutorial', 'subjects', bodyHtml));
});

app.post('/admin/tutorial_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const subjectId = parseInt(req.query.subject_id, 10) || 0;
  const id = parseInt(req.query.id, 10) || 0;
  const title = (req.body.title || '').trim();
  const description = (req.body.description || '').trim();

  if (!title || !subjectId) return res.redirect(`/admin/tutorials.php?subject_id=${subjectId}`);

  if (id) {
    db.prepare('UPDATE tutorials SET title = ?, description = ? WHERE id = ? AND subject_id = ?').run(title, description || null, id, subjectId);
    res.redirect(`/admin/tutorials.php?subject_id=${subjectId}`);
  } else {
    let slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'tutorial';
    let check = db.prepare('SELECT id FROM tutorials WHERE subject_id = ? AND slug = ?').get(subjectId, slug);
    let counter = 1;
    let baseSlug = slug;
    while (check) {
      counter++;
      slug = baseSlug + '-' + counter;
      check = db.prepare('SELECT id FROM tutorials WHERE subject_id = ? AND slug = ?').get(subjectId, slug);
    }
    const maxOrderRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM tutorials WHERE subject_id = ?').get(subjectId);
    const maxOrder = maxOrderRow ? maxOrderRow.m : 0;
    const info = db.prepare('INSERT INTO tutorials (subject_id, slug, title, description, sort_order) VALUES (?, ?, ?, ?, ?)').run(subjectId, slug, title, description || null, maxOrder + 10);
    const newTutId = info.lastInsertRowid;
    res.redirect(`/admin/question_form.php?tutorial_id=${newTutId}&created_tutorial=1`);
  }
});

app.post('/admin/tutorial_delete.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const id = parseInt(req.body.id, 10);
  const subjectId = parseInt(req.body.subject_id, 10);

  if (id) {
    for (const t of ['questions', 'videos', 'pdfs', 'slides', 'notes']) {
      db.prepare(`DELETE FROM ${t} WHERE tutorial_id = ?`).run(id);
    }
    db.prepare('DELETE FROM content_blocks WHERE block_key = ?').run('formula_sheet_t' + id);
    db.prepare('DELETE FROM tutorials WHERE id = ?').run(id);
  }

  res.redirect(`/admin/tutorials.php?subject_id=${subjectId}`);
});

// 6. Questions Management
app.get('/admin/questions.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const questions = db.prepare('SELECT id, code, topic, title, sort_order FROM questions WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);

  let tableRows = questions.map(q => `
    <tr style="border-bottom:1px solid #E2E8F0;">
      <td style="padding:12px;"><span style="background:#EEF2FF; color:#4F46E5; padding:3px 8px; border-radius:4px; font-weight:700; font-family:monospace;">${q.code}</span></td>
      <td style="padding:12px; color:#475569;">${q.topic}</td>
      <td style="padding:12px;"><strong>${q.title}</strong></td>
      <td class="row-actions" style="padding:12px; text-align:right;">
        <a href="/admin/question_form.php?tutorial_id=${tutorialId}&id=${q.id}" style="margin-right:10px; color:#475569; text-decoration:none;">Edit</a>
        <form method="post" action="/admin/question_delete.php" style="display:inline;" onsubmit="return confirm('Delete question ${q.code}?');">
          <input type="hidden" name="id" value="${q.id}">
          <input type="hidden" name="tutorial_id" value="${tutorialId}">
          <button type="submit" style="color:#DC2626; background:transparent; border:none; cursor:pointer; font-size:13px;">Delete</button>
        </form>
      </td>
    </tr>
  `).join('');

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/tutorials.php?subject_id=${tutorial.subject_id}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to ${tutorial.subject_name} tutorials</a></div>
    <div class="toolbar" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
      <span class="meta" style="font-weight:600;">${questions.length} question${questions.length === 1 ? '' : 's'} in ${tutorial.title}</span>
      <a href="/admin/question_form.php?tutorial_id=${tutorialId}" class="btn btn-primary" style="background:#102A56; color:#fff; padding:8px 16px; border-radius:6px; text-decoration:none; font-weight:600; font-size:13px;">+ New Question</a>
    </div>
    ${questions.length === 0 ? '<div class="empty">No questions in this tutorial yet.</div>' : `
      <table style="width:100%; border-collapse:collapse; background:#fff; border:1px solid #E2E8F0; border-radius:8px;">
        <thead>
          <tr style="text-align:left; border-bottom:2px solid #E2E8F0; font-size:12px; color:#64748B;">
            <th style="padding:10px;">Code</th>
            <th style="padding:10px;">Topic</th>
            <th style="padding:10px;">Title</th>
            <th style="padding:10px; text-align:right;">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    `}
  `;

  res.send(renderAdminLayout(`${tutorial.title} — Questions`, 'subjects', bodyHtml));
});

app.get('/admin/question_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const id = parseInt(req.query.id, 10) || 0;
  let q = null;
  if (id) {
    q = db.prepare('SELECT * FROM questions WHERE id = ? AND tutorial_id = ?').get(id, tutorialId);
  }

  const given = q ? JSON.parse(q.given_json || '[]') : [['', '']];
  const hint = q ? JSON.parse(q.hint_json || '{}') : { approach: '', formulas: [''], plan: [''], tip: '' };
  const parts = q ? JSON.parse(q.parts_json || '[]') : [{ label: '', value: '', unit: '' }];
  const steps = q ? JSON.parse(q.steps_json || '[]') : [{ t: '', d: '' }];

  if (!given.length) given.push(['', '']);
  if (!hint.formulas || !hint.formulas.length) hint.formulas = [''];
  if (!hint.plan || !hint.plan.length) hint.plan = [''];
  if (!parts.length) parts.push({ label: '', value: '', unit: '' });
  if (!steps.length) steps.push({ t: '', d: '' });

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  const isCreatedTut = req.query.created_tutorial === '1';

  const givenRowsHtml = given.map(g => `
    <div class="rep-row" style="display:flex; gap:10px; margin-bottom:10px;">
      <input type="text" name="given_label[]" placeholder="Label (e.g. v₀)" value="${escapeHtml(g[0] || '')}" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;">
      <input type="text" name="given_value[]" placeholder="Value (e.g. 50 m/s)" value="${escapeHtml(g[1] || '')}" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;">
      <button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>
    </div>
  `).join('');

  const formulaRowsHtml = hint.formulas.map(f => `
    <div class="rep-row" style="display:flex; gap:10px; margin-bottom:10px;">
      <input type="text" name="formula_items[]" value="${escapeHtml(f)}" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;">
      <button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>
    </div>
  `).join('');

  const planRowsHtml = hint.plan.map(p => `
    <div class="rep-row" style="display:flex; gap:10px; margin-bottom:10px;">
      <textarea name="plan_items[]" rows="2" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;">${escapeHtml(p)}</textarea>
      <button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>
    </div>
  `).join('');

  const quickUnits = ['m/s', 'km/h', 'm/s²', 'rad/s', 'rad/s²', 'rpm', 'Hz', 'N', 'kN', 'N·m', 'kg', 'm', 'mm', 's', 'kPa', 'J', 'W'];
  const unitChipsHtml = quickUnits.map(u => `
    <button type="button" class="chip" onclick="applyQuickUnit('${u}')" style="background:#F1F5F9; border:1px solid #CBD5E1; color:#0F172A; padding:3px 8px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer; font-family:monospace;">${u}</button>
  `).join('');

  const partRowsHtml = parts.map(p => `
    <div class="rep-row" style="display:flex; gap:10px; margin-bottom:10px;">
      <input type="text" name="part_label[]" placeholder="(a) Velocity at t = 8 s" value="${escapeHtml(p.label || '')}" style="flex:2; padding:8px; border:1px solid #CBD5E1; border-radius:6px;">
      <input type="text" name="part_value[]" placeholder="Answer value (e.g. 10)" value="${escapeHtml(p.value !== undefined ? p.value : '')}" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;">
      <input type="text" name="part_unit[]" list="unitSuggestions" placeholder="Unit (e.g. m/s)" value="${escapeHtml(p.unit || '')}" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;">
      <button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>
    </div>
  `).join('');

  const stepRowsHtml = steps.map(s => `
    <div class="rep-row" style="display:flex; flex-direction:column; gap:6px; margin-bottom:12px; background:#F8FAFC; padding:12px; border:1px solid #E2E8F0; border-radius:8px;">
      <input type="text" name="step_title[]" placeholder="Step title (e.g. Step 1: Integrate acceleration)" value="${escapeHtml(s.t || '')}" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;">
      <textarea name="step_desc[]" rows="3" placeholder="Step calculation and explanation" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;">${escapeHtml(s.d || '')}</textarea>
      <button type="button" onclick="this.parentElement.remove()" style="align-self:flex-start; background:none; border:1px solid #FCA5A5; color:#DC2626; padding:4px 10px; border-radius:4px; cursor:pointer; font-size:12px;">Remove step</button>
    </div>
  `).join('');

  const bodyHtml = `
    <datalist id="unitSuggestions">
      <option value="m/s">Velocity (m/s)</option>
      <option value="km/h">Speed (km/h)</option>
      <option value="m/s²">Acceleration (m/s²)</option>
      <option value="rad/s">Angular Velocity (rad/s)</option>
      <option value="rad/s²">Angular Acceleration (rad/s²)</option>
      <option value="rpm">Rotational Speed (rpm)</option>
      <option value="Hz">Frequency (Hz)</option>
      <option value="N">Force (N)</option>
      <option value="kN">Force (kN)</option>
      <option value="N·m">Torque/Moment (N·m)</option>
      <option value="kg">Mass (kg)</option>
      <option value="g">Mass (g)</option>
      <option value="m">Length (m)</option>
      <option value="mm">Length (mm)</option>
      <option value="cm">Length (cm)</option>
      <option value="km">Length (km)</option>
      <option value="s">Time (s)</option>
      <option value="ms">Time (ms)</option>
      <option value="Pa">Pressure (Pa)</option>
      <option value="kPa">Pressure (kPa)</option>
      <option value="MPa">Pressure (MPa)</option>
      <option value="J">Energy/Work (J)</option>
      <option value="kJ">Energy (kJ)</option>
      <option value="W">Power (W)</option>
      <option value="kW">Power (kW)</option>
      <option value="deg">Angle (deg)</option>
      <option value="rad">Angle (rad)</option>
    </datalist>

    <div style="margin-bottom:12px;"><a href="/admin/questions.php?tutorial_id=${tutorialId}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to ${tutorial.title} questions</a></div>
    ${isCreatedTut ? '<div class="ok-msg" style="background:#ECFDF5; color:#065F46; border:1px solid #A7F3D0; padding:12px 16px; border-radius:8px; margin-bottom:18px; font-weight:600;">Tutorial created successfully! Now add your first question for <strong>' + tutorial.title + '</strong> below.</div>' : ''}
    
    <div class="card" style="background: linear-gradient(135deg, #0F172A 0%, #1E293B 100%); color: #fff; border-radius: 12px; padding: 20px; margin-bottom: 24px; border: 1px solid #334155; box-shadow: 0 4px 20px rgba(0,0,0,0.15);">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="background:linear-gradient(135deg, #6366F1, #8B5CF6); width:42px; height:42px; border-radius:10px; display:flex; align-items:center; justify-content:center; font-size:14px; font-weight:bold; color:#fff; box-shadow:0 2px 10px rgba(99,102,241,0.3);">AI</div>
          <div>
            <h2 style="font-size:17px; margin:0; color:#fff; font-weight:700;">Make Question with AI</h2>
            <p style="font-size:12.5px; margin:3px 0 0 0; color:#94A3B8;">Auto-generate complete question details, hints, parts & worked solution using Gemini or DeepSeek AI</p>
          </div>
        </div>
        <button type="button" id="aiToggleBtn" onclick="toggleAiBox()" style="background:#334155; border:1px solid #475569; color:#F8FAFC; padding:7px 16px; border-radius:8px; font-size:13px; font-weight:600; cursor:pointer; transition:all 0.2s;">+ Expand AI Generator</button>
      </div>

      <div id="aiBoxContent" style="display:none; margin-top:20px; padding-top:18px; border-top:1px solid #334155;">
        <div style="display:flex; gap:14px; margin-bottom:14px; flex-wrap:wrap;">
          <div style="flex:1; min-width:220px;">
            <label style="display:block; font-size:12px; font-weight:700; color:#CBD5E1; margin-bottom:6px; text-transform:uppercase; letter-spacing:0.03em;">AI Model</label>
            <select id="aiProvider" style="width:100%; padding:10px; border-radius:8px; border:1.5px solid #475569; background:#0F172A; color:#fff; font-size:13px; font-weight:500;" onchange="onAiProviderChange()">
              <option value="gemini">Google Gemini API (Free / Fast / Vision Supported)</option>
              <option value="deepseek">DeepSeek AI API</option>
            </select>
          </div>
          <div style="flex:2; min-width:280px;">
            <label style="display:block; font-size:12px; font-weight:700; color:#CBD5E1; margin-bottom:6px; text-transform:uppercase; letter-spacing:0.03em;">API Key (<span id="apiKeyHint" style="color:#A7F3D0; font-weight:400; text-transform:none;">Saved in browser</span>)</label>
            <input type="password" id="aiApiKey" placeholder="Enter Gemini or DeepSeek API key" style="width:100%; padding:10px; border-radius:8px; border:1.5px solid #475569; background:#0F172A; color:#fff; font-size:13px; box-sizing:border-box;" onchange="saveAiKey()">
          </div>
        </div>

        <div style="margin-bottom:14px;">
          <label style="display:block; font-size:12px; font-weight:700; color:#CBD5E1; margin-bottom:6px; text-transform:uppercase; letter-spacing:0.03em;">Main Prompt / Question Requirements *</label>
          <textarea id="aiPrompt" rows="3" placeholder="e.g. Create a problem about a particle moving under variable acceleration a(t) = 6t - 4. Find velocity and displacement at t = 3 s. Include step-by-step working." style="width:100%; padding:11px; border-radius:8px; border:1.5px solid #475569; background:#0F172A; color:#fff; font-size:13.5px; box-sizing:border-box; line-height:1.5;"></textarea>
        </div>

        <div style="margin-bottom:18px;">
          <label style="display:block; font-size:12px; font-weight:700; color:#CBD5E1; margin-bottom:6px; text-transform:uppercase; letter-spacing:0.03em;">Optional Diagram Photo (Image to Question)</label>
          <input type="file" id="aiImageFile" accept="image/*" style="font-size:13px; color:#CBD5E1;">
        </div>

        <div id="aiErrorMsg" style="display:none; background:#7F1D1D; color:#FECACA; border:1px solid #991B1B; padding:12px 16px; border-radius:8px; margin-bottom:16px; font-size:13px; font-weight:500;"></div>

        <button type="button" id="aiGenBtn" onclick="generateQuestionWithAi()" style="background:linear-gradient(135deg, #4F46E5, #7C3AED); color:#fff; border:none; padding:12px 24px; border-radius:8px; font-weight:700; font-size:14px; cursor:pointer; display:inline-flex; align-items:center; gap:10px; box-shadow:0 4px 14px rgba(79,70,229,0.4); transition:all 0.2s;">
          <span id="aiBtnText">Generate Question & Auto-Fill Form</span>
        </button>
      </div>
    </div>

    <form method="post" action="/admin/question_form.php?tutorial_id=${tutorialId}${id ? '&id=' + id : ''}" style="max-width:800px;" id="qForm">
      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <h2 style="font-size:16px; margin:0 0 12px 0;">Question Details</h2>
        <div style="display:flex; gap:12px; margin-bottom:14px;">
          <div style="flex:1;">
            <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Code * (e.g. T1.6)</label>
            <input type="text" name="code" value="${escapeHtml(q ? q.code : '')}" required style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">
          </div>
          <div style="flex:2;">
            <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Topic *</label>
            <input type="text" name="topic" value="${escapeHtml(q ? q.topic : '')}" required style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">
          </div>
        </div>
        <div class="field" style="margin-bottom:14px;">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Title *</label>
          <input type="text" name="title" value="${escapeHtml(q ? q.title : '')}" required style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:14px;">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Statement *</label>
          <textarea name="statement" rows="5" required style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">${escapeHtml(q ? q.statement : '')}</textarea>
        </div>
        <div class="field">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Sketch note (optional)</label>
          <textarea name="sketch" rows="2" style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">${escapeHtml(q && q.sketch ? q.sketch : '')}</textarea>
        </div>
      </div>

      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <h2 style="font-size:16px; margin:0 0 12px 0;">Given Values</h2>
        <div id="givenRows">${givenRowsHtml}</div>
        <button type="button" onclick="addGiven()" style="background:none; border:1.5px dashed #CBD5E1; color:#102A56; padding:8px 14px; border-radius:6px; cursor:pointer; font-weight:600; font-size:13px;">+ Add Given Value</button>
      </div>

      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <h2 style="font-size:16px; margin:0 0 12px 0;">Hint & Approach</h2>
        <div class="field" style="margin-bottom:14px;">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Approach</label>
          <textarea name="hint_approach" rows="3" style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">${escapeHtml(hint.approach || '')}</textarea>
        </div>
        <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Formulas</label>
        <div id="formulaRows">${formulaRowsHtml}</div>
        <button type="button" onclick="addFormula()" style="background:none; border:1.5px dashed #CBD5E1; color:#102A56; padding:8px 14px; border-radius:6px; cursor:pointer; font-weight:600; font-size:13px; margin-bottom:16px;">+ Add Formula</button>

        <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Plan Steps</label>
        <div id="planRows">${planRowsHtml}</div>
        <button type="button" onclick="addPlan()" style="background:none; border:1.5px dashed #CBD5E1; color:#102A56; padding:8px 14px; border-radius:6px; cursor:pointer; font-weight:600; font-size:13px; margin-bottom:16px;">+ Add Plan Step</button>

        <div class="field">
          <label style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Tip</label>
          <textarea name="hint_tip" rows="2" style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">${escapeHtml(hint.tip || '')}</textarea>
        </div>
      </div>

      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <h2 style="font-size:16px; margin:0 0 8px 0;">Answer Parts (Interactive Check)</h2>
        <p class="hint" style="font-size:13px; color:#64748B; margin:0 0 12px 0;">Each part is what the student types an answer for and gets checked against.</p>
        <div class="unit-chips" style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:14px; align-items:center;">
          <span style="font-size:12px; font-weight:700; color:#475569; margin-right:4px;">Quick Units:</span>
          ${unitChipsHtml}
        </div>
        <div id="partRows">${partRowsHtml}</div>
        <button type="button" onclick="addPart()" style="background:none; border:1.5px dashed #CBD5E1; color:#102A56; padding:8px 14px; border-radius:6px; cursor:pointer; font-weight:600; font-size:13px;">+ Add Answer Part</button>
      </div>

      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <h2 style="font-size:16px; margin:0 0 12px 0;">Worked Solution Steps</h2>
        <div id="stepRows">${stepRowsHtml}</div>
        <button type="button" onclick="addStep()" style="background:none; border:1.5px dashed #CBD5E1; color:#102A56; padding:8px 14px; border-radius:6px; cursor:pointer; font-weight:600; font-size:13px;">+ Add Worked Step</button>
      </div>

      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:10px; padding:20px; margin-bottom:16px;">
        <h2 style="font-size:16px; margin:0 0 12px 0;">Full Solution (LaTeX / Text)</h2>
        <textarea name="original" rows="10" style="width:100%; padding:10px; border:1.5px solid #E2E8F0; border-radius:6px; box-sizing:border-box;">${escapeHtml(q ? q.original : '')}</textarea>
      </div>

      <div class="save-bar" style="display:flex; gap:10px; margin-top:20px;">
        <a href="/admin/questions.php?tutorial_id=${tutorialId}" class="btn btn-outline" style="padding:10px 16px; border:1px solid #CBD5E1; border-radius:6px; text-decoration:none; color:#334155;">Cancel</a>
        <button type="submit" class="btn btn-primary" style="background:#102A56; color:#fff; border:none; padding:10px 24px; border-radius:6px; font-weight:600; cursor:pointer;">${q ? 'Save changes' : 'Create question'}</button>
      </div>
    </form>
    <script>
    function applyQuickUnit(unit) {
      var inputs = document.querySelectorAll('input[name="part_unit[]"]');
      if (inputs.length > 0) {
        var targetInput = inputs[inputs.length - 1];
        for (var i = inputs.length - 1; i >= 0; i--) {
          if (document.activeElement === inputs[i]) {
            targetInput = inputs[i];
            break;
          }
        }
        targetInput.value = unit;
        targetInput.focus();
      }
    }
    function addGiven() {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; gap:10px; margin-bottom:10px;';
      div.innerHTML = '<input type="text" name="given_label[]" placeholder="Label" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><input type="text" name="given_value[]" placeholder="Value" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>';
      document.getElementById('givenRows').appendChild(div);
    }
    function addFormula() {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; gap:10px; margin-bottom:10px;';
      div.innerHTML = '<input type="text" name="formula_items[]" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>';
      document.getElementById('formulaRows').appendChild(div);
    }
    function addPlan() {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; gap:10px; margin-bottom:10px;';
      div.innerHTML = '<textarea name="plan_items[]" rows="2" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"></textarea><button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>';
      document.getElementById('planRows').appendChild(div);
    }
    function addPart() {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; gap:10px; margin-bottom:10px;';
      div.innerHTML = '<input type="text" name="part_label[]" placeholder="Label" style="flex:2; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><input type="text" name="part_value[]" placeholder="Value" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><input type="text" name="part_unit[]" list="unitSuggestions" placeholder="Unit (e.g. m/s)" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>';
      document.getElementById('partRows').appendChild(div);
    }
    function addStep() {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; flex-direction:column; gap:6px; margin-bottom:12px; background:#F8FAFC; padding:12px; border:1px solid #E2E8F0; border-radius:8px;';
      div.innerHTML = '<input type="text" name="step_title[]" placeholder="Step title" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;"><textarea name="step_desc[]" rows="3" placeholder="Step calculation and explanation" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;"></textarea><button type="button" onclick="this.parentElement.remove()" style="align-self:flex-start; background:none; border:1px solid #FCA5A5; color:#DC2626; padding:4px 10px; border-radius:4px; cursor:pointer; font-size:12px;">Remove step</button>';
      document.getElementById('stepRows').appendChild(div);
    }

    function toggleAiBox() {
      var content = document.getElementById('aiBoxContent');
      var btn = document.getElementById('aiToggleBtn');
      if (content.style.display === 'none') {
        content.style.display = 'block';
        btn.textContent = '– Collapse AI Generator';
        loadAiKey();
      } else {
        content.style.display = 'none';
        btn.textContent = '+ Expand AI Generator';
      }
    }

    function onAiProviderChange() {
      loadAiKey();
    }

    function loadAiKey() {
      var provider = document.getElementById('aiProvider').value;
      var key = localStorage.getItem('ai_key_' + provider) || '';
      document.getElementById('aiApiKey').value = key;
    }

    function saveAiKey() {
      var provider = document.getElementById('aiProvider').value;
      var key = document.getElementById('aiApiKey').value.trim();
      if (key) {
        localStorage.setItem('ai_key_' + provider, key);
      }
    }

    async function generateQuestionWithAi() {
      var provider = document.getElementById('aiProvider').value;
      var apiKey = document.getElementById('aiApiKey').value.trim();
      var prompt = document.getElementById('aiPrompt').value.trim();
      var topic = (document.querySelector('input[name="topic"]') ? document.querySelector('input[name="topic"]').value : '').trim();

      var errBox = document.getElementById('aiErrorMsg');
      errBox.style.display = 'none';

      if (!apiKey) {
        errBox.textContent = 'Please enter your ' + (provider === 'gemini' ? 'Google Gemini' : 'DeepSeek') + ' API key.';
        errBox.style.display = 'block';
        return;
      }
      if (!prompt) {
        errBox.textContent = 'Please enter a prompt or question requirement.';
        errBox.style.display = 'block';
        return;
      }

      saveAiKey();

      var btn = document.getElementById('aiGenBtn');
      var btnText = document.getElementById('aiBtnText');
      btn.disabled = true;
      btnText.textContent = 'Generating Question... Please wait';

      var imageBase64 = null;
      var fileInput = document.getElementById('aiImageFile');
      if (fileInput && fileInput.files && fileInput.files[0]) {
        try {
          imageBase64 = await new Promise(function(resolve, reject) {
            var reader = new FileReader();
            reader.onload = function(e) { resolve(e.target.result); };
            reader.onerror = reject;
            reader.readAsDataURL(fileInput.files[0]);
          });
        } catch(e) {}
      }

      try {
        var res = await fetch('/api/ai_generate_question.php', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: provider,
            api_key: apiKey,
            prompt: prompt,
            topic: topic,
            image_base64: imageBase64
          })
        });

        var data = await res.json();

        if (!res.ok || data.error) {
          throw new Error(data.error || 'Failed to generate question with AI');
        }

        if (data.success && data.data) {
          applyAiDataToForm(data.data);
          alert('Success! Question generated and form fields auto-filled below. Please review and click Save.');
        } else {
          throw new Error('Invalid response received from AI service.');
        }
      } catch (err) {
        errBox.textContent = err.message || 'An error occurred during AI generation.';
        errBox.style.display = 'block';
      } finally {
        btn.disabled = false;
        btnText.textContent = 'Generate Question & Auto-Fill Form';
      }
    }

    function applyAiDataToForm(d) {
      if (d.code) document.querySelector('input[name="code"]').value = d.code;
      if (d.topic) document.querySelector('input[name="topic"]').value = d.topic;
      if (d.title) document.querySelector('input[name="title"]').value = d.title;
      if (d.statement) document.querySelector('textarea[name="statement"]').value = d.statement;
      if (d.sketch !== undefined) document.querySelector('textarea[name="sketch"]').value = d.sketch || '';

      if (d.given && Array.isArray(d.given)) {
        document.getElementById('givenRows').innerHTML = '';
        d.given.forEach(function(g) {
          addGivenWithValues(g[0] || '', g[1] || '');
        });
      }

      if (d.hint) {
        if (d.hint.approach) document.querySelector('textarea[name="hint_approach"]').value = d.hint.approach;
        if (d.hint.tip) document.querySelector('textarea[name="hint_tip"]').value = d.hint.tip;

        if (d.hint.formulas && Array.isArray(d.hint.formulas)) {
          document.getElementById('formulaRows').innerHTML = '';
          d.hint.formulas.forEach(function(f) { addFormulaWithValue(f); });
        }
        if (d.hint.plan && Array.isArray(d.hint.plan)) {
          document.getElementById('planRows').innerHTML = '';
          d.hint.plan.forEach(function(p) { addPlanWithValue(p); });
        }
      }

      if (d.parts && Array.isArray(d.parts)) {
        document.getElementById('partRows').innerHTML = '';
        d.parts.forEach(function(p) {
          addPartWithValues(p.label || '', p.value !== undefined ? p.value : '', p.unit || '');
        });
      }

      if (d.steps && Array.isArray(d.steps)) {
        document.getElementById('stepRows').innerHTML = '';
        d.steps.forEach(function(s) {
          addStepWithValues(s.t || '', s.d || '');
        });
      }

      if (d.original) document.querySelector('textarea[name="original"]').value = d.original;
      if (d.seed !== undefined) document.querySelector('textarea[name="seed"]').value = d.seed || '';
    }

    function addGivenWithValues(l, v) {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; gap:10px; margin-bottom:10px;';
      div.innerHTML = '<input type="text" name="given_label[]" placeholder="Label" value="' + escapeAttr(l) + '" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><input type="text" name="given_value[]" placeholder="Value" value="' + escapeAttr(v) + '" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>';
      document.getElementById('givenRows').appendChild(div);
    }
    function addFormulaWithValue(f) {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; gap:10px; margin-bottom:10px;';
      div.innerHTML = '<input type="text" name="formula_items[]" value="' + escapeAttr(f) + '" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>';
      document.getElementById('formulaRows').appendChild(div);
    }
    function addPlanWithValue(p) {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; gap:10px; margin-bottom:10px;';
      div.innerHTML = '<textarea name="plan_items[]" rows="2" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;">' + escapeHtml(p) + '</textarea><button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>';
      document.getElementById('planRows').appendChild(div);
    }
    function addPartWithValues(l, v, u) {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; gap:10px; margin-bottom:10px;';
      div.innerHTML = '<input type="text" name="part_label[]" placeholder="Label" value="' + escapeAttr(l) + '" style="flex:2; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><input type="text" name="part_value[]" placeholder="Value" value="' + escapeAttr(v) + '" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><input type="text" name="part_unit[]" list="unitSuggestions" placeholder="Unit" value="' + escapeAttr(u) + '" style="flex:1; padding:8px; border:1px solid #CBD5E1; border-radius:6px;"><button type="button" onclick="this.parentElement.remove()" style="background:none; border:1px solid #FCA5A5; color:#DC2626; padding:6px 12px; border-radius:6px; cursor:pointer;">Remove</button>';
      document.getElementById('partRows').appendChild(div);
    }
    function addStepWithValues(t, d) {
      var div = document.createElement('div');
      div.className = 'rep-row';
      div.style.cssText = 'display:flex; flex-direction:column; gap:6px; margin-bottom:12px; background:#F8FAFC; padding:12px; border:1px solid #E2E8F0; border-radius:8px;';
      div.innerHTML = '<input type="text" name="step_title[]" placeholder="Step title" value="' + escapeAttr(t) + '" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;"><textarea name="step_desc[]" rows="3" placeholder="Step calculation" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:6px; box-sizing:border-box;">' + escapeHtml(d) + '</textarea><button type="button" onclick="this.parentElement.remove()" style="align-self:flex-start; background:none; border:1px solid #FCA5A5; color:#DC2626; padding:4px 10px; border-radius:4px; cursor:pointer; font-size:12px;">Remove step</button>';
      document.getElementById('stepRows').appendChild(div);
    }
    function escapeAttr(s) { return String(s || '').replace(/"/g, '&quot;'); }
    function escapeHtml(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
    </script>
  `;

  res.send(renderAdminLayout(q ? 'Edit Question' : 'New Question', 'subjects', bodyHtml));
});

app.post('/admin/question_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const id = parseInt(req.query.id, 10) || 0;
  const code = (req.body.code || '').trim();
  const topic = (req.body.topic || '').trim();
  const title = (req.body.title || '').trim();
  const statement = (req.body.statement || '').trim();
  const sketch = (req.body.sketch || '').trim();
  const figCaption = (req.body.fig_caption || '').trim();
  const seed = (req.body.seed || '').trim();
  const approach = (req.body.hint_approach || '').trim();
  const tip = (req.body.hint_tip || '').trim();
  const original = (req.body.original || '').trim();

  if (!code || !topic || !title || !statement || !tutorialId) {
    return res.redirect(`/admin/questions.php?tutorial_id=${tutorialId}`);
  }

  const givenLabels = Array.isArray(req.body.given_label) ? req.body.given_label : (req.body.given_label ? [req.body.given_label] : []);
  const givenValues = Array.isArray(req.body.given_value) ? req.body.given_value : (req.body.given_value ? [req.body.given_value] : []);
  const given = [];
  givenLabels.forEach((gl, i) => {
    const l = (gl || '').trim();
    const v = (givenValues[i] || '').trim();
    if (l || v) given.push([l, v]);
  });

  const rawFormulas = Array.isArray(req.body.formula_items) ? req.body.formula_items : (req.body.formula_items ? [req.body.formula_items] : []);
  const formulas = rawFormulas.map(x => (x || '').trim()).filter(x => x !== '');

  const rawPlan = Array.isArray(req.body.plan_items) ? req.body.plan_items : (req.body.plan_items ? [req.body.plan_items] : []);
  const plan = rawPlan.map(x => (x || '').trim()).filter(x => x !== '');

  const partLabels = Array.isArray(req.body.part_label) ? req.body.part_label : (req.body.part_label ? [req.body.part_label] : []);
  const partValues = Array.isArray(req.body.part_value) ? req.body.part_value : (req.body.part_value ? [req.body.part_value] : []);
  const partUnits = Array.isArray(req.body.part_unit) ? req.body.part_unit : (req.body.part_unit ? [req.body.part_unit] : []);
  const parts = [];
  partLabels.forEach((pl, i) => {
    const l = (pl || '').trim();
    const v = (partValues[i] || '').trim();
    const u = (partUnits[i] || '').trim();
    if (l || v) {
      parts.push({ label: l, value: !isNaN(v) && v !== '' ? Number(v) : v, unit: u });
    }
  });

  const stepTitles = Array.isArray(req.body.step_title) ? req.body.step_title : (req.body.step_title ? [req.body.step_title] : []);
  const stepDescs = Array.isArray(req.body.step_desc) ? req.body.step_desc : (req.body.step_desc ? [req.body.step_desc] : []);
  const steps = [];
  stepTitles.forEach((st, i) => {
    const t = (st || '').trim();
    const d = (stepDescs[i] || '').trim();
    if (t || d) steps.push({ t, d });
  });

  const givenJson = JSON.stringify(given);
  const hintJson = JSON.stringify({ approach, formulas, plan, tip });
  const partsJson = JSON.stringify(parts);
  const stepsJson = JSON.stringify(steps);

  if (id) {
    db.prepare(`
      UPDATE questions SET code = ?, topic = ?, title = ?, statement = ?, sketch = ?, fig_caption = ?, given_json = ?, hint_json = ?, seed = ?, parts_json = ?, steps_json = ?, original = ?
      WHERE id = ? AND tutorial_id = ?
    `).run(code, topic, title, statement, sketch || null, figCaption || null, givenJson, hintJson, seed || null, partsJson, stepsJson, original, id, tutorialId);
  } else {
    const qKey = 'q' + code.toLowerCase().replace(/[^a-z0-9]/g, '') + Math.random().toString(36).substring(2, 6);
    const maxOrderRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM questions WHERE tutorial_id = ?').get(tutorialId);
    const maxOrder = maxOrderRow ? maxOrderRow.m : 0;

    db.prepare(`
      INSERT INTO questions (tutorial_id, q_key, code, topic, title, statement, sketch, fig_caption, given_json, hint_json, seed, parts_json, steps_json, original, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(tutorialId, qKey, code, topic, title, statement, sketch || null, figCaption || null, givenJson, hintJson, seed || null, partsJson, stepsJson, original, maxOrder + 10);
  }

  res.redirect(`/admin/questions.php?tutorial_id=${tutorialId}`);
});

app.post('/admin/question_delete.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const id = parseInt(req.body.id, 10);
  const tutorialId = parseInt(req.body.tutorial_id, 10);

  if (id) {
    db.prepare('DELETE FROM questions WHERE id = ?').run(id);
  }

  res.redirect(`/admin/questions.php?tutorial_id=${tutorialId}`);
});

// Videos Management Routes
app.get('/admin/videos.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const videos = db.prepare('SELECT * FROM videos WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);

  let tableRows = videos.map(v => `
    <tr style="border-bottom:1px solid #F1F5F9;">
      <td style="padding:14px 16px; font-weight:600; color:#0F172A;">${v.title}</td>
      <td style="padding:14px 16px;"><a href="${v.url}" target="_blank" rel="noopener" style="color:#2563EB; font-weight:500; text-decoration:none;">${v.url} &rarr;</a></td>
      <td style="padding:14px 16px; color:#64748B; font-size:13px;">${v.description || '—'}</td>
      <td class="row-actions" style="padding:14px 16px; text-align:right;">
        <a href="/admin/video_form.php?tutorial_id=${tutorialId}&id=${v.id}" style="color:#475569; font-weight:600; text-decoration:none; margin-right:12px;">Edit</a>
        <form method="post" action="/admin/video_delete.php" style="display:inline; margin:0;" onsubmit="return confirm('Delete this video?');">
          <input type="hidden" name="id" value="${v.id}">
          <input type="hidden" name="tutorial_id" value="${tutorialId}">
          <button type="submit" style="color:#DC2626; background:transparent; border:none; cursor:pointer; font-weight:600; font-size:13px; padding:0;">Delete</button>
        </form>
      </td>
    </tr>
  `).join('');

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/tutorials.php?subject_id=${tutorial.subject_id}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to ${tutorial.subject_name} tutorials</a></div>
    <div class="toolbar" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
      <div>
        <h2 style="margin:0; font-size:18px; color:#1E293B; font-weight:700;">Videos for ${tutorial.title}</h2>
        <span class="meta" style="color:#64748B; font-size:13px;">${videos.length} video${videos.length === 1 ? '' : 's'} attached</span>
      </div>
      <a href="/admin/video_form.php?tutorial_id=${tutorialId}" class="btn btn-primary" style="background:#D97706; color:#fff; padding:9px 18px; border-radius:8px; text-decoration:none; font-weight:600; font-size:13.5px;">+ New Video</a>
    </div>
    ${videos.length === 0 ? '<div class="empty" style="background:#fff; padding:40px; text-align:center; border-radius:12px; border:1px solid #E2E8F0; color:#64748B;">No videos added yet — paste a YouTube link to add one.</div>' : `
      <table style="width:100%; border-collapse:collapse; background:#fff; border:1px solid #E2E8F0; border-radius:10px; overflow:hidden;">
        <thead>
          <tr style="background:#F8FAFC; border-bottom:2px solid #E2E8F0; text-align:left; font-size:12.5px; color:#475569;">
            <th style="padding:12px 16px;">Title</th>
            <th style="padding:12px 16px;">YouTube / Video Link</th>
            <th style="padding:12px 16px;">Description</th>
            <th style="padding:12px 16px; text-align:right;">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    `}
  `;

  res.send(renderAdminLayout('Videos', 'subjects', bodyHtml));
});

app.get('/admin/video_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const id = parseInt(req.query.id, 10) || 0;
  let v = null;
  if (id) {
    v = db.prepare('SELECT * FROM videos WHERE id = ? AND tutorial_id = ?').get(id, tutorialId);
  }

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/videos.php?tutorial_id=${tutorialId}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to videos</a></div>
    <form method="post" action="/admin/video_form.php?tutorial_id=${tutorialId}${id ? '&id=' + id : ''}" style="max-width:640px;">
      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:12px; padding:24px; margin-bottom:20px;">
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Video Title *</label>
          <input type="text" name="title" value="${v ? (v.title || '') : ''}" placeholder="e.g. Worked example: T1.1 walkthrough video" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">YouTube / Video Link *</label>
          <input type="url" name="url" value="${v ? (v.url || '') : ''}" placeholder="https://www.youtube.com/watch?v=... or https://youtu.be/..." required style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;">
          <span style="display:block; font-size:12px; color:#64748B; margin-top:4px;">Paste any YouTube video link (e.g. https://www.youtube.com/watch?v=VIDEO_ID). Students can play it directly in the workbook.</span>
        </div>
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Description <span style="font-weight:400; color:#64748B;">(optional)</span></label>
          <textarea name="description" rows="3" placeholder="Brief summary of what this video explains..." style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box; line-height:1.5;">${v ? (v.description || '') : ''}</textarea>
        </div>
      </div>
      <div class="save-bar" style="display:flex; gap:12px;">
        <a href="/admin/videos.php?tutorial_id=${tutorialId}" class="btn btn-outline" style="padding:10px 20px; border-radius:8px; border:1px solid #CBD5E1; text-decoration:none; color:#334155; font-weight:600;">Cancel</a>
        <button type="submit" class="btn btn-primary" style="background:#D97706; color:#fff; padding:10px 24px; border-radius:8px; border:none; font-weight:700; cursor:pointer;">${v ? 'Save changes' : 'Add Video'}</button>
      </div>
    </form>
  `;

  res.send(renderAdminLayout(v ? 'Edit Video' : 'New Video', 'subjects', bodyHtml));
});

app.post('/admin/video_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const id = parseInt(req.query.id, 10) || 0;
  const title = (req.body.title || '').trim();
  const url = (req.body.url || '').trim();
  const description = (req.body.description || '').trim();

  if (!title || !url || !tutorialId) {
    return res.redirect(`/admin/videos.php?tutorial_id=${tutorialId}`);
  }

  if (id) {
    db.prepare('UPDATE videos SET title = ?, url = ?, description = ? WHERE id = ? AND tutorial_id = ?').run(title, url, description || null, id, tutorialId);
  } else {
    const maxOrderRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM videos WHERE tutorial_id = ?').get(tutorialId);
    const maxOrder = maxOrderRow ? maxOrderRow.m : 0;
    db.prepare('INSERT INTO videos (tutorial_id, title, url, description, sort_order) VALUES (?, ?, ?, ?, ?)').run(tutorialId, title, url, description || null, maxOrder + 10);
  }

  res.redirect(`/admin/videos.php?tutorial_id=${tutorialId}`);
});

app.post('/admin/video_delete.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const id = parseInt(req.body.id, 10);
  const tutorialId = parseInt(req.body.tutorial_id, 10);

  if (id) {
    db.prepare('DELETE FROM videos WHERE id = ?').run(id);
  }

  res.redirect(`/admin/videos.php?tutorial_id=${tutorialId}`);
});

// PDF Documents Management Routes
app.get('/admin/pdfs.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const pdfs = db.prepare('SELECT * FROM pdfs WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);

  let tableRows = pdfs.map(p => `
    <tr style="border-bottom:1px solid #F1F5F9;">
      <td style="padding:14px 16px; font-weight:600; color:#0F172A;">${p.title}</td>
      <td style="padding:14px 16px;"><a href="${p.url}" target="_blank" rel="noopener" style="color:#2563EB; font-weight:500; text-decoration:none;">Open PDF &rarr;</a></td>
      <td style="padding:14px 16px; color:#64748B; font-size:13px;">${p.description || '—'}</td>
      <td class="row-actions" style="padding:14px 16px; text-align:right;">
        <a href="/admin/pdf_form.php?tutorial_id=${tutorialId}&id=${p.id}" style="color:#475569; font-weight:600; text-decoration:none; margin-right:12px;">Edit</a>
        <form method="post" action="/admin/pdf_delete.php" style="display:inline; margin:0;" onsubmit="return confirm('Delete this PDF?');">
          <input type="hidden" name="id" value="${p.id}">
          <input type="hidden" name="tutorial_id" value="${tutorialId}">
          <button type="submit" style="color:#DC2626; background:transparent; border:none; cursor:pointer; font-weight:600; font-size:13px; padding:0;">Delete</button>
        </form>
      </td>
    </tr>
  `).join('');

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/tutorials.php?subject_id=${tutorial.subject_id}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to ${tutorial.subject_name} tutorials</a></div>
    <div class="toolbar" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
      <div>
        <h2 style="margin:0; font-size:18px; color:#1E293B; font-weight:700;">PDF Documents for ${tutorial.title}</h2>
        <span class="meta" style="color:#64748B; font-size:13px;">${pdfs.length} PDF document${pdfs.length === 1 ? '' : 's'} attached</span>
      </div>
      <a href="/admin/pdf_form.php?tutorial_id=${tutorialId}" class="btn btn-primary" style="background:#059669; color:#fff; padding:9px 18px; border-radius:8px; text-decoration:none; font-weight:600; font-size:13.5px;">+ New PDF</a>
    </div>
    ${pdfs.length === 0 ? '<div class="empty" style="background:#fff; padding:40px; text-align:center; border-radius:12px; border:1px solid #E2E8F0; color:#64748B;">No PDF documents added yet.</div>' : `
      <table style="width:100%; border-collapse:collapse; background:#fff; border:1px solid #E2E8F0; border-radius:10px; overflow:hidden;">
        <thead>
          <tr style="background:#F8FAFC; border-bottom:2px solid #E2E8F0; text-align:left; font-size:12.5px; color:#475569;">
            <th style="padding:12px 16px;">Title</th>
            <th style="padding:12px 16px;">Link / File</th>
            <th style="padding:12px 16px;">Description</th>
            <th style="padding:12px 16px; text-align:right;">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    `}
  `;

  res.send(renderAdminLayout('PDF Documents', 'subjects', bodyHtml));
});

app.get('/admin/pdf_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const id = parseInt(req.query.id, 10) || 0;
  let p = null;
  if (id) {
    p = db.prepare('SELECT * FROM pdfs WHERE id = ? AND tutorial_id = ?').get(id, tutorialId);
  }

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/pdfs.php?tutorial_id=${tutorialId}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to PDF documents</a></div>
    <form method="post" action="/admin/pdf_form.php?tutorial_id=${tutorialId}${id ? '&id=' + id : ''}" style="max-width:640px;">
      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:12px; padding:24px; margin-bottom:20px;">
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Document Title *</label>
          <input type="text" name="title" value="${p ? (p.title || '') : ''}" placeholder="e.g. Lecture Notes — Chapter 2 Dynamics PDF" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">PDF Link / URL *</label>
          <input type="text" name="url" value="${p ? (p.url || '') : ''}" placeholder="https://example.com/document.pdf or file link" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Description / Notes <span style="font-weight:400; color:#64748B;">(optional)</span></label>
          <textarea name="description" rows="3" placeholder="Brief summary of what this PDF covers..." style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box; line-height:1.5;">${p ? (p.description || '') : ''}</textarea>
        </div>
      </div>
      <div class="save-bar" style="display:flex; gap:12px;">
        <a href="/admin/pdfs.php?tutorial_id=${tutorialId}" class="btn btn-outline" style="padding:10px 20px; border-radius:8px; border:1px solid #CBD5E1; text-decoration:none; color:#334155; font-weight:600;">Cancel</a>
        <button type="submit" class="btn btn-primary" style="background:#059669; color:#fff; padding:10px 24px; border-radius:8px; border:none; font-weight:700; cursor:pointer;">${p ? 'Save changes' : 'Add PDF Document'}</button>
      </div>
    </form>
  `;

  res.send(renderAdminLayout(p ? 'Edit PDF' : 'New PDF', 'subjects', bodyHtml));
});

app.post('/admin/pdf_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const id = parseInt(req.query.id, 10) || 0;
  const title = (req.body.title || '').trim();
  const url = (req.body.url || '').trim();
  const description = (req.body.description || '').trim();

  if (!title || !url || !tutorialId) {
    return res.redirect(`/admin/pdfs.php?tutorial_id=${tutorialId}`);
  }

  if (id) {
    db.prepare('UPDATE pdfs SET title = ?, url = ?, description = ? WHERE id = ? AND tutorial_id = ?').run(title, url, description || null, id, tutorialId);
  } else {
    const maxOrderRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM pdfs WHERE tutorial_id = ?').get(tutorialId);
    const maxOrder = maxOrderRow ? maxOrderRow.m : 0;
    db.prepare('INSERT INTO pdfs (tutorial_id, title, url, description, sort_order) VALUES (?, ?, ?, ?, ?)').run(tutorialId, title, url, description || null, maxOrder + 10);
  }

  res.redirect(`/admin/pdfs.php?tutorial_id=${tutorialId}`);
});

app.post('/admin/pdf_delete.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const id = parseInt(req.body.id, 10);
  const tutorialId = parseInt(req.body.tutorial_id, 10);

  if (id) {
    db.prepare('DELETE FROM pdfs WHERE id = ?').run(id);
  }

  res.redirect(`/admin/pdfs.php?tutorial_id=${tutorialId}`);
});

// Slides (Google Slides / PowerPoint / PDF decks) per tutorial
app.get('/admin/slides.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const slides = db.prepare('SELECT * FROM slides WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);

  let tableRows = slides.map(p => `
    <tr style="border-bottom:1px solid #F1F5F9;">
      <td style="padding:14px 16px; font-weight:600; color:#0F172A;">${escapeHtml(p.title)}</td>
      <td style="padding:14px 16px;"><a href="${escapeHtml(p.url)}" target="_blank" rel="noopener" style="color:#2563EB; font-weight:500; text-decoration:none;">Open slides &rarr;</a></td>
      <td style="padding:14px 16px; color:#64748B; font-size:13px;">${escapeHtml(p.description || '—')}</td>
      <td class="row-actions" style="padding:14px 16px; text-align:right;">
        <a href="/admin/slide_form.php?tutorial_id=${tutorialId}&id=${p.id}" style="color:#475569; font-weight:600; text-decoration:none; margin-right:12px;">Edit</a>
        <form method="post" action="/admin/slide_delete.php" style="display:inline; margin:0;" onsubmit="return confirm('Delete these slides?');">
          <input type="hidden" name="id" value="${p.id}">
          <input type="hidden" name="tutorial_id" value="${tutorialId}">
          <button type="submit" style="color:#DC2626; background:transparent; border:none; cursor:pointer; font-weight:600; font-size:13px; padding:0;">Delete</button>
        </form>
      </td>
    </tr>
  `).join('');

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/tutorials.php?subject_id=${tutorial.subject_id}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to ${tutorial.subject_name} tutorials</a></div>
    <div class="toolbar" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
      <div>
        <h2 style="margin:0; font-size:18px; color:#1E293B; font-weight:700;">Slides for ${tutorial.title}</h2>
        <span class="meta" style="color:#64748B; font-size:13px;">${slides.length} slide deck${slides.length === 1 ? '' : 's'} attached</span>
      </div>
      <a href="/admin/slide_form.php?tutorial_id=${tutorialId}" class="btn btn-primary" style="background:#0891B2; color:#fff; padding:9px 18px; border-radius:8px; text-decoration:none; font-weight:600; font-size:13.5px;">+ New Slides</a>
    </div>
    ${slides.length === 0 ? '<div class="empty" style="background:#fff; padding:40px; text-align:center; border-radius:12px; border:1px solid #E2E8F0; color:#64748B;">No slides added yet. Add a Google Slides, PowerPoint (.pptx) or PDF link.</div>' : `
      <table style="width:100%; border-collapse:collapse; background:#fff; border:1px solid #E2E8F0; border-radius:10px; overflow:hidden;">
        <thead>
          <tr style="background:#F8FAFC; border-bottom:2px solid #E2E8F0; text-align:left; font-size:12.5px; color:#475569;">
            <th style="padding:12px 16px;">Title</th>
            <th style="padding:12px 16px;">Link / File</th>
            <th style="padding:12px 16px;">Description</th>
            <th style="padding:12px 16px; text-align:right;">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    `}
  `;

  res.send(renderAdminLayout('Slides', 'subjects', bodyHtml));
});

app.get('/admin/slide_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const id = parseInt(req.query.id, 10) || 0;
  let p = null;
  if (id) {
    p = db.prepare('SELECT * FROM slides WHERE id = ? AND tutorial_id = ?').get(id, tutorialId);
  }

  const newHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/slides.php?tutorial_id=${tutorialId}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to slides</a></div>
    <form method="post" action="/admin/slide_form.php?tutorial_id=${tutorialId}" style="max-width:680px;">
      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:12px; padding:24px; margin-bottom:20px;">
        ${req.query.err ? '<div style="background:#FEF2F2; color:#DC2626; border:1px solid #FCA5A5; padding:12px 16px; border-radius:8px; margin-bottom:16px; font-weight:600;">Each slide needs both a title and a link.</div>' : ''}
        <p style="margin:0 0 14px; font-size:13px; color:#64748B;">Add one or more slide decks: Google Slides, PowerPoint (.pptx) or PDF links. (Google Slides: Share &rarr; "Anyone with the link".)</p>
        <div id="slideRows"><div class="slide-row" style="border:1px solid #E2E8F0; border-radius:10px; padding:16px; margin-bottom:14px; background:#F8FAFC;"><div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;"><strong class="slide-row-n" style="font-size:13px; color:#0891B2;">Slide 1</strong><button type="button" class="slide-row-del" style="background:none; border:none; color:#DC2626; font-weight:600; cursor:pointer; font-size:12.5px;">Remove</button></div><div class="field" style="margin-bottom:12px;"><label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Title *</label><input type="text" name="title[0]" placeholder="e.g. Lecture 3 — Relative Motion slides" style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;"></div><div class="field" style="margin-bottom:12px;"><label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Slides Link / URL</label><input type="text" name="url[0]" placeholder="https://docs.google.com/presentation/d/... or a .pptx / .pdf link" style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;"></div><div class="field"><label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Description <span style="font-weight:400; color:#64748B;">(optional)</span></label><input type="text" name="description[0]" placeholder="What these slides cover" style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;"></div></div></div>
        <button type="button" id="addSlideRow" style="background:#ECFEFF; color:#0891B2; border:1px dashed #0891B2; padding:10px 16px; border-radius:8px; font-weight:700; cursor:pointer; width:100%; font-size:13.5px;">+ Add another slide</button>
      </div>
      <div class="save-bar" style="display:flex; gap:12px;">
        <a href="/admin/slides.php?tutorial_id=${tutorialId}" class="btn btn-outline" style="padding:10px 20px; border-radius:8px; border:1px solid #CBD5E1; text-decoration:none; color:#334155; font-weight:600;">Cancel</a>
        <button type="submit" class="btn btn-primary" style="background:#0891B2; color:#fff; padding:10px 24px; border-radius:8px; border:none; font-weight:700; cursor:pointer;">Save slides</button>
      </div>
    </form>
<script>
(function(){
  var box = document.getElementById('slideRows'), add = document.getElementById('addSlideRow');
  if (!box || !add) return;
  var tpl = box.querySelector('.slide-row').cloneNode(true);
  function renumber(){
    var rows = box.querySelectorAll('.slide-row');
    rows.forEach(function(r, i){
      r.querySelector('.slide-row-n').textContent = 'Slide ' + (i + 1);
      r.querySelectorAll('[name]').forEach(function(el){ el.name = el.name.replace(/\\[\\d*\\]$/, '[' + i + ']'); });
      r.querySelector('.slide-row-del').style.visibility = rows.length > 1 ? 'visible' : 'hidden';
    });
  }
  box.addEventListener('click', function(e){
    if (!e.target.classList.contains('slide-row-del')) return;
    if (box.querySelectorAll('.slide-row').length > 1) e.target.closest('.slide-row').remove();
    renumber();
  });
  add.addEventListener('click', function(){
    var r = tpl.cloneNode(true);
    r.querySelectorAll('input').forEach(function(i){ i.value = ''; });
    box.appendChild(r); renumber();
    r.querySelector('input[type=text]').focus();
  });
  renumber();
})();
</script>
  `;

  const bodyHtml = p ? `
    <div style="margin-bottom:12px;"><a href="/admin/slides.php?tutorial_id=${tutorialId}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to slides</a></div>
    <form method="post" action="/admin/slide_form.php?tutorial_id=${tutorialId}${id ? '&id=' + id : ''}" style="max-width:640px;">
      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:12px; padding:24px; margin-bottom:20px;">
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Slide Deck Title *</label>
          <input type="text" name="title" value="${p ? escapeHtml(p.title || '') : ''}" placeholder="e.g. Lecture 3 — Relative Motion slides" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Slides Link / URL *</label>
          <input type="text" name="url" value="${p ? escapeHtml(p.url || '') : ''}" placeholder="https://docs.google.com/presentation/d/... or a .pptx / .pdf link" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Description / Notes <span style="font-weight:400; color:#64748B;">(optional)</span></label>
          <textarea name="description" rows="3" placeholder="Brief summary of what these slides cover..." style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box; line-height:1.5;">${p ? escapeHtml(p.description || '') : ''}</textarea>
        </div>
      </div>
      <div class="save-bar" style="display:flex; gap:12px;">
        <a href="/admin/slides.php?tutorial_id=${tutorialId}" class="btn btn-outline" style="padding:10px 20px; border-radius:8px; border:1px solid #CBD5E1; text-decoration:none; color:#334155; font-weight:600;">Cancel</a>
        <button type="submit" class="btn btn-primary" style="background:#0891B2; color:#fff; padding:10px 24px; border-radius:8px; border:none; font-weight:700; cursor:pointer;">${p ? 'Save changes' : 'Add Slides'}</button>
      </div>
    </form>
  ` : newHtml;

  res.send(renderAdminLayout(p ? 'Edit Slides' : 'New Slides', 'subjects', bodyHtml));
});

app.post('/admin/slide_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const id = parseInt(req.query.id, 10) || 0;
  if (!tutorialId) return res.redirect('/admin/subjects.php');
  const list = v => (Array.isArray(v) ? v : (v == null ? [] : [v])).map(x => String(x || '').trim());

  if (id) {
    const title = list(req.body.title)[0] || '';
    const url = list(req.body.url)[0] || '';
    const description = list(req.body.description)[0] || '';
    if (!title || !url) return res.redirect(`/admin/slides.php?tutorial_id=${tutorialId}`);
    db.prepare('UPDATE slides SET title = ?, url = ?, description = ? WHERE id = ? AND tutorial_id = ?').run(title, url, description || null, id, tutorialId);
  } else {
    // One or more decks at once (title[] / url[] / description[])
    const titles = list(req.body.title), urls = list(req.body.url), descs = list(req.body.description);
    const rows = [];
    for (let i = 0; i < Math.max(titles.length, urls.length); i++) {
      const t = titles[i] || '', u = urls[i] || '';
      if (!t && !u) continue;
      if (!t || !u) return res.redirect(`/admin/slide_form.php?tutorial_id=${tutorialId}&err=1`);
      rows.push([t, u, descs[i] || null]);
    }
    if (!rows.length) return res.redirect(`/admin/slide_form.php?tutorial_id=${tutorialId}&err=1`);
    let order = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM slides WHERE tutorial_id = ?').get(tutorialId).m;
    const ins = db.prepare('INSERT INTO slides (tutorial_id, title, url, description, sort_order) VALUES (?, ?, ?, ?, ?)');
    for (const [t, u, d] of rows) { order += 10; ins.run(tutorialId, t, u, d, order); }
  }

  res.redirect(`/admin/slides.php?tutorial_id=${tutorialId}`);
});

app.post('/admin/slide_delete.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const id = parseInt(req.body.id, 10);
  const tutorialId = parseInt(req.body.tutorial_id, 10);

  if (id) {
    db.prepare('DELETE FROM slides WHERE id = ?').run(id);
  }

  res.redirect(`/admin/slides.php?tutorial_id=${tutorialId}`);
});

// Text Notes Management Routes
app.get('/admin/notes.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const notes = db.prepare('SELECT * FROM notes WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);

  let notesHtml = notes.map(n => `
    <div style="background:#fff; border:1.5px solid #E2E8F0; border-radius:12px; padding:20px; box-shadow:0 2px 8px rgba(0,0,0,0.03);">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px;">
        <div>
          <h3 style="margin:0 0 4px 0; font-size:16.5px; font-weight:700; color:#0F172A;">${n.title}</h3>
          ${n.description ? `<span style="font-size:12px; color:#64748B; background:#F1F5F9; padding:2px 8px; border-radius:4px;">${n.description}</span>` : ''}
        </div>
        <div style="display:flex; gap:10px; align-items:center;">
          <a href="/admin/note_form.php?tutorial_id=${tutorialId}&id=${n.id}" style="color:#475569; font-weight:600; text-decoration:none; font-size:13px;">Edit</a>
          <form method="post" action="/admin/note_delete.php" style="display:inline; margin:0;" onsubmit="return confirm('Delete this text note?');">
            <input type="hidden" name="id" value="${n.id}">
            <input type="hidden" name="tutorial_id" value="${tutorialId}">
            <button type="submit" style="color:#DC2626; background:transparent; border:none; cursor:pointer; font-weight:600; font-size:13px; padding:0;">Delete</button>
          </form>
        </div>
      </div>
      <div style="background:#F8FAFC; border:1px solid #F1F5F9; border-radius:8px; padding:14px 16px; font-size:13.5px; line-height:1.6; color:#334155; white-space:pre-wrap; max-height:220px; overflow-y:auto;">
        ${n.content}
      </div>
    </div>
  `).join('');

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/tutorials.php?subject_id=${tutorial.subject_id}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to ${tutorial.subject_name} tutorials</a></div>
    <div class="toolbar" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
      <div>
        <h2 style="margin:0; font-size:18px; color:#1E293B; font-weight:700;">Text Notes & Reading Material for ${tutorial.title}</h2>
        <span class="meta" style="color:#64748B; font-size:13px;">${notes.length} text note${notes.length === 1 ? '' : 's'} attached</span>
      </div>
      <a href="/admin/note_form.php?tutorial_id=${tutorialId}" class="btn btn-primary" style="background:#7C3AED; color:#fff; padding:9px 18px; border-radius:8px; text-decoration:none; font-weight:600; font-size:13.5px;">+ New Text Note</a>
    </div>
    ${notes.length === 0 ? '<div class="empty" style="background:#fff; padding:40px; text-align:center; border-radius:12px; border:1px solid #E2E8F0; color:#64748B;">No text notes added yet.</div>' : `
      <div style="display:flex; flex-direction:column; gap:16px;">
        ${notesHtml}
      </div>
    `}
  `;

  res.send(renderAdminLayout('Text Notes', 'subjects', bodyHtml));
});

app.get('/admin/note_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const tutorial = db.prepare('SELECT t.*, s.name AS subject_name FROM tutorials t JOIN subjects s ON s.id = t.subject_id WHERE t.id = ?').get(tutorialId);
  if (!tutorial) return res.redirect('/admin/subjects.php');

  const id = parseInt(req.query.id, 10) || 0;
  let n = null;
  if (id) {
    n = db.prepare('SELECT * FROM notes WHERE id = ? AND tutorial_id = ?').get(id, tutorialId);
  }

  const bodyHtml = `
    <div style="margin-bottom:12px;"><a href="/admin/notes.php?tutorial_id=${tutorialId}" style="color:#102A56; text-decoration:none; font-size:13px;">&larr; Back to text notes</a></div>
    <form method="post" action="/admin/note_form.php?tutorial_id=${tutorialId}${id ? '&id=' + id : ''}" style="max-width:720px;">
      <div class="card" style="background:#fff; border:1px solid #E2E8F0; border-radius:12px; padding:24px; margin-bottom:20px;">
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Note Title *</label>
          <input type="text" name="title" value="${n ? (n.title || '') : ''}" placeholder="e.g. Fundamental Concepts & Key Equations" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Category / Tag <span style="font-weight:400; color:#64748B;">(optional)</span></label>
          <input type="text" name="description" value="${n ? (n.description || '') : ''}" placeholder="e.g. Summary, Formulas, Homework Tip" style="width:100%; padding:10px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box;">
        </div>
        <div class="field" style="margin-bottom:16px;">
          <label style="display:block; font-weight:700; font-size:13px; color:#1E293B; margin-bottom:6px;">Text / Content Body *</label>
          <textarea name="content" rows="10" placeholder="Write full text notes, explanations, formulas, or study instructions here..." required style="width:100%; padding:12px; border-radius:8px; border:1px solid #CBD5E1; font-size:14px; box-sizing:border-box; line-height:1.6; font-family:inherit;">${n ? (n.content || '') : ''}</textarea>
        </div>
      </div>
      <div class="save-bar" style="display:flex; gap:12px;">
        <a href="/admin/notes.php?tutorial_id=${tutorialId}" class="btn btn-outline" style="padding:10px 20px; border-radius:8px; border:1px solid #CBD5E1; text-decoration:none; color:#334155; font-weight:600;">Cancel</a>
        <button type="submit" class="btn btn-primary" style="background:#7C3AED; color:#fff; padding:10px 24px; border-radius:8px; border:none; font-weight:700; cursor:pointer;">${n ? 'Save changes' : 'Add Text Note'}</button>
      </div>
    </form>
  `;

  res.send(renderAdminLayout(n ? 'Edit Text Note' : 'New Text Note', 'subjects', bodyHtml));
});

app.post('/admin/note_form.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const tutorialId = parseInt(req.query.tutorial_id, 10) || 0;
  const id = parseInt(req.query.id, 10) || 0;
  const title = (req.body.title || '').trim();
  const content = (req.body.content || '').trim();
  const description = (req.body.description || '').trim();

  if (!title || !content || !tutorialId) {
    return res.redirect(`/admin/notes.php?tutorial_id=${tutorialId}`);
  }

  if (id) {
    db.prepare('UPDATE notes SET title = ?, content = ?, description = ? WHERE id = ? AND tutorial_id = ?').run(title, content, description || null, id, tutorialId);
  } else {
    const maxOrderRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM notes WHERE tutorial_id = ?').get(tutorialId);
    const maxOrder = maxOrderRow ? maxOrderRow.m : 0;
    db.prepare('INSERT INTO notes (tutorial_id, title, content, description, sort_order) VALUES (?, ?, ?, ?, ?)').run(tutorialId, title, content, description || null, maxOrder + 10);
  }

  res.redirect(`/admin/notes.php?tutorial_id=${tutorialId}`);
});

app.post('/admin/note_delete.php', (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.is_admin) return res.redirect('/login.html');

  const id = parseInt(req.body.id, 10);
  const tutorialId = parseInt(req.body.tutorial_id, 10);

  if (id) {
    db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  }

  res.redirect(`/admin/notes.php?tutorial_id=${tutorialId}`);
});

// API Routes for PDFs and Text Notes
app.get('/api/pdfs.php', (req, res) => {
  const tutorialId = parseInt(req.query.tutorial, 10) || 0;
  if (!tutorialId) return res.json({ pdfs: [] });
  const rows = db.prepare('SELECT * FROM pdfs WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);
  res.json({ pdfs: rows });
});

app.get('/api/slides.php', (req, res) => {
  const tutorialId = parseInt(req.query.tutorial, 10) || 0;
  if (!tutorialId) return res.json({ slides: [] });
  const rows = db.prepare('SELECT * FROM slides WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);
  res.json({ slides: rows });
});

app.get('/api/notes.php', (req, res) => {
  const tutorialId = parseInt(req.query.tutorial, 10) || 0;
  if (!tutorialId) return res.json({ notes: [] });
  const rows = db.prepare('SELECT * FROM notes WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC').all(tutorialId);
  res.json({ notes: rows });
});

app.get('/admin/admin.css', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'admin.css'));
});

// Serve static frontend files — only the public page files in the top folder
// (pages, styles, the workbook script, images, robots/sitemap). The database,
// server code, PHP, seed data and config are never served.
const PUBLIC_FILE = /^\/(?:[A-Za-z0-9_.-]+\.(?:html|css|jpg|jpeg|png|svg|webp|ico|txt|xml)|workbook\.js|site\.js)$/;
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path === '/') return next();
  if (!PUBLIC_FILE.test(req.path)) return res.status(404).send('Not found');
  next();
});
app.use(express.static(__dirname, { dotfiles: 'ignore', index: 'index.html' }));

module.exports = app;

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`MCEN2003 Machine Dynamics Website running at http://localhost:${PORT}`);
  });
}
