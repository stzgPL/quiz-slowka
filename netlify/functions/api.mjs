import { neon } from "@netlify/neon";

// Adres bazy jest w zmiennej środowiskowej (NETLIFY_DATABASE_URL), nigdy w kodzie.
const sql = neon(process.env.NETLIFY_DATABASE_URL || process.env.DATABASE_URL);

let ready;
const init = () =>
  (ready ||= (async () => {
    await sql`CREATE TABLE IF NOT EXISTS lobbies (
      code text PRIMARY KEY, host_id text NOT NULL,
      status text NOT NULL DEFAULT 'lobby', mode text NOT NULL DEFAULT 'choosing',
      seconds int NOT NULL DEFAULT 30, questions jsonb NOT NULL DEFAULT '[]'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS players (
      code text NOT NULL, player_id text NOT NULL, name text NOT NULL,
      score int NOT NULL DEFAULT 0, results jsonb NOT NULL DEFAULT '[]'::jsonb,
      joined_at timestamptz NOT NULL DEFAULT now(), seen_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (code, player_id))`;
  })());

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const bad = (msg, status = 400) => json({ error: msg }, status);
const clean = (n) => String(n ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 20);
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";

export default async (req) => {
  if (req.method !== "POST") return bad("Użyj POST", 405);
  let b;
  try { b = await req.json(); } catch { return bad("Niepoprawne dane"); }
  const pid = String(b.playerId || "").slice(0, 64);
  const code = String(b.code || "").toUpperCase().slice(0, 4);
  if (!pid) return bad("Brak identyfikatora gracza");

  try {
    await init();
    switch (b.action) {
      case "create": {
        const name = clean(b.name);
        if (!name) return bad("Wpisz swoją nazwę.");
        await sql`DELETE FROM lobbies WHERE created_at < now() - interval '1 day'`;
        await sql`DELETE FROM players WHERE code NOT IN (SELECT code FROM lobbies)`;
        for (let i = 0; i < 8; i++) {
          const c = Array.from({ length: 4 }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join("");
          const r = await sql`INSERT INTO lobbies (code, host_id) VALUES (${c}, ${pid}) ON CONFLICT DO NOTHING RETURNING code`;
          if (r.length) {
            await sql`INSERT INTO players (code, player_id, name) VALUES (${c}, ${pid}, ${name})`;
            return json({ code: c });
          }
        }
        return bad("Nie udało się utworzyć lobby, spróbuj ponownie.", 500);
      }

      case "join": {
        const name = clean(b.name);
        if (!name) return bad("Wpisz swoją nazwę.");
        const [l] = await sql`SELECT host_id, status, mode FROM lobbies WHERE code = ${code}`;
        if (!l) return bad("Nie ma lobby o takim kodzie.", 404);
        const ex = await sql`SELECT 1 FROM players WHERE code = ${code} AND player_id = ${pid}`;
        if (!ex.length) {
          if (l.mode === "solo") return bad("Host gra sam – to lobby jest zamknięte.");
          if (l.status !== "lobby") return bad("Quiz już się rozpoczął.");
          const [{ n }] = await sql`SELECT count(*)::int AS n FROM players WHERE code = ${code}`;
          if (n >= 30) return bad("Lobby jest pełne.");
        }
        await sql`INSERT INTO players (code, player_id, name) VALUES (${code}, ${pid}, ${name})
                  ON CONFLICT (code, player_id) DO UPDATE SET name = EXCLUDED.name, seen_at = now()`;
        return json({ hostId: l.host_id });
      }

      case "mode": {
        const m = b.mode === "solo" ? "solo" : "group";
        const r = await sql`UPDATE lobbies SET mode = ${m} WHERE code = ${code} AND host_id = ${pid} RETURNING code`;
        return r.length ? json({ ok: true }) : bad("Tylko host może to zrobić.", 403);
      }

      case "rename": {
        const name = clean(b.name);
        if (!name) return bad("Wpisz nazwę.");
        await sql`UPDATE players SET name = ${name} WHERE code = ${code} AND player_id = ${pid}`;
        return json({ ok: true });
      }

      case "leave": {
        await sql`DELETE FROM players WHERE code = ${code} AND player_id = ${pid}`;
        return json({ ok: true });
      }

      case "start": {
        const qs = Array.isArray(b.questions) ? b.questions.slice(0, 200) : [];
        if (!qs.length) return bad("Brak pytań.");
        const questions = qs.map((q) => ({
          question: String(q.question).slice(0, 200),
          answers: (Array.isArray(q.answers) ? q.answers : []).map((a) => String(a).slice(0, 200)),
          correctIndex: Number(q.correctIndex) | 0,
          correctText: String(q.correctText).slice(0, 200),
        }));
        const secs = Math.max(0, Math.min(600, Number(b.seconds) | 0));
        const ok = await sql`SELECT 1 FROM lobbies WHERE code = ${code} AND host_id = ${pid}
                             AND mode = 'group' AND status IN ('lobby', 'finished')`;
        if (!ok.length) return bad("Nie można rozpocząć quizu.", 403);
        await sql`UPDATE players SET score = 0, results = '[]'::jsonb WHERE code = ${code}`;
        await sql`UPDATE lobbies SET status = 'playing', seconds = ${secs},
                  questions = ${JSON.stringify(questions)}::jsonb WHERE code = ${code}`;
        return json({ ok: true });
      }

      case "reset": {
        await sql`UPDATE lobbies SET status = 'lobby' WHERE code = ${code} AND host_id = ${pid} AND status = 'finished'`;
        return json({ ok: true });
      }

      case "answer": {
        const idx = Number(b.idx) | 0;
        const index = Number(b.index) | 0;
        const [l] = await sql`SELECT questions, status FROM lobbies WHERE code = ${code}`;
        const q = l && l.status === "playing" ? l.questions[idx] : null;
        if (!q) return bad("Brak takiego pytania.");
        const correct = index === q.correctIndex;
        const entry = {
          question: q.question,
          correct,
          given: index >= 0 ? q.answers[index] ?? null : null,
          correctText: q.correctText,
        };
        const r = await sql`UPDATE players
          SET score = score + ${correct ? 1 : 0}::int, results = results || ${JSON.stringify([entry])}::jsonb
          WHERE code = ${code} AND player_id = ${pid} AND jsonb_array_length(results) = ${idx}::int
          RETURNING score`;
        if (!r.length) return bad("Na to pytanie już odpowiedziałeś.");
        return json({ correct, correctIndex: q.correctIndex, correctText: q.correctText });
      }

      case "state": {
        const [l] = await sql`SELECT host_id, status, mode, seconds, questions FROM lobbies WHERE code = ${code}`;
        if (!l) return bad("To lobby już nie istnieje.", 404);
        await sql`UPDATE players SET seen_at = now() WHERE code = ${code} AND player_id = ${pid}`;
        const rows = await sql`SELECT player_id, name, score, jsonb_array_length(results) AS answered
                               FROM players WHERE code = ${code} AND seen_at > now() - interval '60 seconds'
                               ORDER BY joined_at`;
        const total = l.questions.length;
        let status = l.status;
        if (status === "playing" && rows.length && rows.every((r) => r.answered >= total)) {
          await sql`UPDATE lobbies SET status = 'finished' WHERE code = ${code} AND status = 'playing'`;
          status = "finished";
        }
        return json({
          hostId: l.host_id,
          status,
          mode: l.mode,
          seconds: l.seconds,
          total,
          // Poprawne odpowiedzi nie są wysyłane graczom przed udzieleniem odpowiedzi.
          questions: status === "playing" ? l.questions.map(({ question, answers }) => ({ question, answers })) : undefined,
          players: rows.map((r) => ({ id: r.player_id, name: r.name, score: r.score, answered: r.answered })),
        });
      }

      default:
        return bad("Nieznana akcja.");
    }
  } catch (e) {
    console.error(e);
    return bad("Błąd serwera lub bazy danych.", 500);
  }
};

export const config = { path: "/api" };
