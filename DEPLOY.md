# Hosting the whole site on Vercel (with GitHub) + Turso database

The site runs as one Vercel project: the pages are served as static files and
`server.js` runs the API and admin panel. The database is **Turso** — hosted
SQLite (libSQL), same SQL as the local `database/app.db`. Turso is needed
because Vercel does not keep files: a plain SQLite file there resets within
minutes and loses every student, name and answer.

Every push to `main` on GitHub redeploys the site automatically.

## 1. Create the Turso database (once)

1. Go to <https://turso.tech> and sign up (you can use your GitHub account).
2. Create a database, e.g. `mcen2003`. Pick the region closest to your students
   (for Perth/Australia choose Sydney if offered).
3. On the database page, copy the **Database URL** — it starts with `libsql://`.
4. Create a **token** for that database (button "Create Token" / "Generate
   token", read & write). Copy it — it is shown only once.

Do not put the URL or token in any file in the repository.

## 2. Create the Vercel project (once)

1. Go to <https://vercel.com>, sign in with GitHub.
2. **Add New… → Project**, import `allasmoule/MCEN2003-Machine-Dynamics_Project_website`.
3. Framework preset: **Other**. Leave build/output settings empty —
   `vercel.json` in the repo controls the build.
4. Open **Environment Variables** and add:

   | Name | Value |
   | --- | --- |
   | `TURSO_DATABASE_URL` | the `libsql://…` URL from step 1 |
   | `TURSO_AUTH_TOKEN` | the token from step 1 |
   | `ADMIN_CODE` | *(optional)* your own admin code; if not set it is `110071` |

5. Click **Deploy**.

If you add or change a variable later, redeploy (Deployments → ⋯ → Redeploy)
so the site picks it up.

## 3. Check it works

Open `https://<your-site>.vercel.app/api/health`. You should see:

```json
{ "ok": true, "database": "turso", "persistent": true, "subjects": 1, "tutorials": 1, "questions": 5, ... }
```

- `"database": "turso"` — saved data persists. 
- `"database": "temporary"` — the Turso variables are missing or misspelled;
  the admin panel also shows a red warning. Fix them in Vercel and redeploy.

On the very first start the empty Turso database fills itself with the current
content (subject, Tutorial 1 questions, videos, PDFs, notes, formula sheet). No
students are copied.

Then: log in at `/login.html` with a Student ID, and with the admin code to
open `/admin`.

## Local development

- `npm install`, then `npm start` → <http://localhost:3000>, using the local
  file `database/app.db` (no Turso needed).
- To run locally against the live Turso database, set `TURSO_DATABASE_URL` and
  `TURSO_AUTH_TOKEN` in your shell before `npm start`. Careful: that is real data.

## Notes

- The PHP files (`api/*.php`, `admin/*.php`, `includes/`) are for cPanel
  hosting only. Vercel ignores them; they keep using `database/app.db`.
- Node 22 is required (`"engines"` in `package.json`).
