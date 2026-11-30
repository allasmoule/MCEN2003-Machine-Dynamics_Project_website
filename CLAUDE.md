# MCEN2003 Machine Dynamics website — rules for anyone changing this project

The site owner speaks Bangla / Banglish. Reply in the same mix they use, and keep it short.

## Rule 1 — Ask once before you build anything (every time)

Before creating **any** content or feature, ask the owner one round of questions and wait
for the answer. Do this **every time**, even when the request looks clear. Ask everything
you need in that one message (do not drip-feed questions), then build exactly what was
confirmed.

In that one message, always confirm:
- **What** will be made (subject / tutorial / questions / something else), and its name.
- **Where** it goes (which subject, which tutorial).
- **How many** (e.g. number of questions) and the **topic**.
- Anything only the owner can give: video / PDF / slide links, figures, due dates.
- Propose sensible defaults in the question (e.g. "5 questions, numeric answers, OK?")
  so the owner can just say "yes".

Do not start writing files before the answer arrives.

## Rule 2 — Build what is asked, at the level that is asked

| The owner says… | You build… |
| --- | --- |
| **"Subjects"** / "new subject banaw" | A new **subject** (name, slug, institution, description). |
| A subject + **"Tutorials banaw"** / "subject er vitor tutorial" | A new **tutorial inside that subject**. |
| A subject + tutorial + **"question banaw"** | New **questions inside that tutorial** (same format as Tutorial 1). |
| Videos / PDFs / slides / notes / formula sheet for a tutorial | Add them to **that tutorial**. |
| Anything else | Build it the same way: ask first (Rule 1), then build it. |

If the subject or tutorial named does not exist yet, say so in the Rule 1 question and
offer to create it first.

## How content is stored (read before building)

- **Database:** SQLite.
  - **Vercel (live site):** Turso (hosted SQLite / libSQL), used by `server.js` when
    `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` are set. Setup steps: `DEPLOY.md`.
    `/api/health` shows which database is in use.
  - **Local / cPanel:** the file `database/app.db`, shared by **Node** (`server.js`) and
    **PHP** (`api/`, `admin/`, `includes/`, cPanel only — Vercel cannot run PHP).
  - Both Node drivers (`libsql`, `node:sqlite`) use the same synchronous
    `prepare().get/all/run` and `exec()`; keep new code to that API so it works on both.
- **Content made by a developer goes in seed files in git**, not straight into the database.
  Both backends load them on start (`seedTutorialFiles()` in `server.js`,
  `seed_tutorial_files()` in `includes/db.php`):
  - `seed/tutorials/<tutorial-slug>.json` — one file per tutorial: questions, videos, PDFs,
    slides, notes, formula sheet. Questions are upserted by `id`.
  - `seed/questions_seed.json` — Tutorial 1's original 5 questions (legacy, do not edit).
- **Subjects:** the seeders currently attach every tutorial file to the subject
  `mcen2003-machine-dynamics` only. A **new subject**, or a tutorial in any other subject,
  first needs the seeders extended (e.g. a `"subject"` slug field in the tutorial file, plus
  `seed/subjects/<slug>.json` for the subject itself). Update **both** seeders the same way.
- The owner can also create subjects / tutorials / questions directly in the **admin panel**
  (`/admin`). That writes to the live database only, not to git.
- The full step-by-step for tutorials and questions (ids, codes, question JSON format,
  teaching extras in `workbook.js`, answer checking with a script, testing) is in
  `.claude/skills/add-tutorial/SKILL.md`. Follow it.

## Rule 3 — Keep Node and PHP in step

Any change to login, the API, the database schema or the admin panel must be made in
**both** `server.js` and the matching PHP files, so the site behaves the same on cPanel
and in Node.

## Login and student activity (how it works now)

- `login.html` has a **Subject** dropdown and one **Student ID** box. A new ID creates an
  account and logs in; a known ID logs back in. The chosen subject is saved in
  `enrollments` (a student can be enrolled in several). First-time students are then asked
  for their name (`api/profile.php`).
- After login students go to their **Student Portal** (`portal.html`, data from
  `api/portal.php`): profile + name edit, per-tutorial progress, their own question-wise
  answers (never the correct answers), and activity history. If a page sent them to login
  (`?next=`), they go back there instead.
- Every public page's menu has a **Student Login** button (`data-auth-link`); `site.js`
  turns it into **My Portal** / **Admin Panel** when logged in. New public `.js` files must
  be added to the static whitelist in `server.js` (`PUBLIC_FILE`) and to `vercel.json`.
- The **admin code** typed in the same box opens the admin panel. It is `ADMIN_CODE`
  (env var for Node, `includes/config.php` / `config.php` for PHP). Never print it in
  client-side JavaScript.
- Every answer a student checks in the workbook is sent to `api/activity.php` and stored in
  `student_activity`. Admin sees it at **Students → View activity** (`/admin/student.php?id=`).

## Testing and committing

- Test against a **copy** of the database, never the real one:
  `DB_PATH=<scratch copy> PORT=3099 node server.js` (Node), or a temporary `config.php`
  defining `SQLITE_PATH` for PHP (`php -S localhost:3098`), deleted afterwards.
- After changing `workbook.js`, bump its `?v=` number in `tutorial1.html` so browsers load
  the new file.
- `database/app.db` is a clean copy in git. A running server changes it — do not commit
  those changes. Rebuild it only with `npm run db:build` (servers stopped).
- Commit or push only when the owner asks.
