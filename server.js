import express from "express";
import cors from "cors";
import cron from "node-cron";
import dayjs from "dayjs";
import { Pool } from "pg";
import nodemailer from "nodemailer";

// ====== ENV ======
const {
  PORT = 8080,
  TZ = "America/Bogota",
  CRON_EXPR = "*/10 * * * *", // cada 10 minutos
  DATABASE_URL,
  SMTP_HOST,            // ej: smtp.office365.com
  SMTP_PORT,            // ej: 587
  SMTP_SECURE = "false",// "true" para 465, "false" para 587 con STARTTLS
  SMTP_USER,            // tu correo
  SMTP_PASS,            // tu contraseña o "app password"
  FROM_EMAIL            // remitente visible (tu correo)
} = process.env;

if (!DATABASE_URL) {
  console.error("Falta DATABASE_URL");
  process.exit(1);
}
if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS || !FROM_EMAIL) {
  console.error("Faltan variables SMTP: SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/FROM_EMAIL");
  process.exit(1);
}

// ====== DB ======
const pool = new Pool({ connectionString: DATABASE_URL });

async function initSchema() {
  await pool.query(`
    create extension if not exists pgcrypto;
    create table if not exists solicitudes (
      id uuid primary key default gen_random_uuid(),
      destinatario text not null,
      asunto text not null,
      dependencia text,
      radicado text,
      fecha_envio date not null,
      fecha_limite date not null,
      medio text,
      observaciones text,
      respondido boolean not null default false,
      fecha_respuesta date,
      recordatorio_manual_enviado boolean not null default false,
      alerta_automatica_enviada boolean not null default false,
      alerta_automatica_ult_intento timestamptz
    );
    create index if not exists idx_solicitudes_limite on solicitudes (fecha_limite);
    create index if not exists idx_solicitudes_respondido on solicitudes (respondido);
  `);
}

// ====== EMAIL ======
const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: Number(SMTP_PORT),
  secure: SMTP_SECURE === "true",
  auth: { user: SMTP_USER, pass: SMTP_PASS }
});

function buildReminderText(row) {
  return `Cordial saludo.

El ${row.fecha_envio} remitimos la solicitud de información relacionada con: ${row.asunto}.

De acuerdo con el término establecido, la fecha límite (${row.fecha_limite}) ya expiró. Agradecemos su respuesta o actualización del estado a la mayor brevedad posible.

Datos de referencia:
- Dependencia: ${row.dependencia ?? "N/D"}
- Radicado: ${row.radicado ?? "N/D"}
- Medio de envío: ${row.medio ?? "Correo"}

Quedamos atentos.

Atentamente,
(Equipo de Auditoría/OCI)`;
}

async function enviarReiteracion(row) {
  const subject = `Reiteración: Solicitud de información – ${row.asunto}`;
  const text = buildReminderText(row);
  await transporter.sendMail({
    from: FROM_EMAIL,
    to: row.destinatario,
    subject,
    text
  });
}

// ====== APP ======
const app = express();
app.use(cors());
app.use(express.json());

// Health
app.get("/health", (_req, res) => {
  res.json({ ok: true, tz: TZ, now: new Date().toISOString() });
});

// Crear solicitud
app.post("/api/solicitudes", async (req, res) => {
  try {
    const {
      destinatario, asunto, dependencia, radicado,
      fecha_envio, fecha_limite, medio, observaciones
    } = req.body;

    if (!destinatario || !asunto || !fecha_envio || !fecha_limite) {
      return res.status(400).json({ ok: false, error: "Faltan campos obligatorios" });
    }

    const { rows } = await pool.query(`
      insert into solicitudes
      (destinatario, asunto, dependencia, radicado, fecha_envio, fecha_limite, medio, observaciones)
      values ($1,$2,$3,$4,$5,$6,$7,$8)
      returning *;
    `, [destinatario, asunto, dependencia, radicado, fecha_envio, fecha_limite, medio, observaciones]);

    res.json({ ok: true, data: rows[0] });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Listar
app.get("/api/solicitudes", async (_req, res) => {
  try {
    const { rows } = await pool.query(`select * from solicitudes order by fecha_limite asc`);
    res.json({ ok: true, data: rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Marcar respondida / desmarcar
app.patch("/api/solicitudes/:id/respondida", async (req, res) => {
  try {
    const { id } = req.params;
    const respondido = !!req.body.respondido;
    const fecha_respuesta = respondido ? dayjs().format("YYYY-MM-DD") : null;
    const { rows } = await pool.query(`
      update solicitudes
      set respondido=$1, fecha_respuesta=$2
      where id=$3
      returning *;
    `, [respondido, fecha_respuesta, id]);
    res.json({ ok: true, data: rows[0] });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// ====== CRON ======
cron.schedule(CRON_EXPR, async () => {
  try {
    const today = dayjs().format("YYYY-MM-DD");
    const { rows } = await pool.query(`
      select * from solicitudes
      where respondido = false
        and fecha_limite <= $1
    `, [today]);

    for (const row of rows) {
      try {
        await enviarReiteracion(row);
        await pool.query(`
          update solicitudes
          set alerta_automatica_enviada = true,
              alerta_automatica_ult_intento = now()
          where id = $1
        `, [row.id]);
        console.log("[CRON] Enviado a", row.destinatario, "solicitud", row.id);
      } catch (e) {
        console.error("[CRON] Error enviando", row.id, e?.message || e);
        await pool.query(`
          update solicitudes
          set alerta_automatica_ult_intento = now()
          where id = $1
        `, [row.id]);
      }
    }
  } catch (e) {
    console.error("[CRON] Error general:", e?.message || e);
  }
}, { timezone: TZ });

// Start
initSchema().then(() => {
  app.listen(PORT, () => console.log(`Backend OK en :${PORT}`));
});
