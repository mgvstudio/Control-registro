const express = require('express');
const QRCode = require('qrcode');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 3000;
fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
const db = new DatabaseSync(path.join(__dirname, 'data', 'registro.db'));
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT DEFAULT 'Conferencia',
    date TEXT,
    location TEXT,
    capacity INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS attendees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT,
    phone TEXT,
    company TEXT,
    code TEXT NOT NULL UNIQUE,
    checked_in_at TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_att_event ON attendees(event_id);
`);

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const newCode = () => crypto.randomBytes(5).toString('hex').toUpperCase();
const str = (v) => (v == null ? '' : String(v).trim());
const wrap = (fn) => (req, res) => {
  try { fn(req, res); } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
};

// ---------- Eventos ----------
const EVENT_SELECT = `
  SELECT e.*,
    (SELECT COUNT(*) FROM attendees a WHERE a.event_id = e.id) AS registered,
    (SELECT COUNT(*) FROM attendees a WHERE a.event_id = e.id AND a.checked_in_at IS NOT NULL) AS checked_in
  FROM events e`;

app.get('/api/events', wrap((req, res) => {
  res.json(db.prepare(`${EVENT_SELECT} ORDER BY e.date DESC, e.id DESC`).all());
}));

app.post('/api/events', wrap((req, res) => {
  const { name, type, date, location, capacity } = req.body;
  if (!str(name)) return res.status(400).json({ error: 'El nombre es obligatorio' });
  const r = db.prepare('INSERT INTO events (name,type,date,location,capacity) VALUES (?,?,?,?,?)')
    .run(str(name), str(type) || 'Conferencia', str(date), str(location), Number(capacity) || 0);
  res.status(201).json(db.prepare(`${EVENT_SELECT} WHERE e.id = ?`).get(r.lastInsertRowid));
}));

app.put('/api/events/:id', wrap((req, res) => {
  const { name, type, date, location, capacity } = req.body;
  if (!str(name)) return res.status(400).json({ error: 'El nombre es obligatorio' });
  db.prepare('UPDATE events SET name=?,type=?,date=?,location=?,capacity=? WHERE id=?')
    .run(str(name), str(type), str(date), str(location), Number(capacity) || 0, req.params.id);
  res.json(db.prepare(`${EVENT_SELECT} WHERE e.id = ?`).get(req.params.id));
}));

app.delete('/api/events/:id', wrap((req, res) => {
  db.prepare('DELETE FROM events WHERE id=?').run(req.params.id);
  res.status(204).end();
}));

// ---------- Asistentes ----------
app.get('/api/events/:id/attendees', wrap((req, res) => {
  res.json(db.prepare('SELECT * FROM attendees WHERE event_id=? ORDER BY name COLLATE NOCASE').all(req.params.id));
}));

app.post('/api/events/:id/attendees', wrap((req, res) => {
  const ev = db.prepare(`${EVENT_SELECT} WHERE e.id = ?`).get(req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento no encontrado' });
  const { name, email, phone, company } = req.body;
  if (!str(name)) return res.status(400).json({ error: 'El nombre es obligatorio' });
  if (ev.capacity > 0 && ev.registered >= ev.capacity)
    return res.status(409).json({ error: 'El evento alcanzó su cupo máximo' });
  if (str(email) && db.prepare('SELECT 1 FROM attendees WHERE event_id=? AND lower(email)=lower(?)').get(ev.id, str(email)))
    return res.status(409).json({ error: 'Ese correo ya está registrado en este evento' });
  const r = db.prepare('INSERT INTO attendees (event_id,name,email,phone,company,code) VALUES (?,?,?,?,?,?)')
    .run(ev.id, str(name), str(email), str(phone), str(company), newCode());
  res.status(201).json(db.prepare('SELECT * FROM attendees WHERE id=?').get(r.lastInsertRowid));
}));

app.delete('/api/attendees/:id', wrap((req, res) => {
  db.prepare('DELETE FROM attendees WHERE id=?').run(req.params.id);
  res.status(204).end();
}));

// ---------- Check-in ----------
// Acepta id numérico del asistente o código (QR). { undo: true } revierte.
app.post('/api/checkin', wrap((req, res) => {
  const { id, code, undo } = req.body;
  const att = id
    ? db.prepare('SELECT * FROM attendees WHERE id=?').get(id)
    : db.prepare('SELECT * FROM attendees WHERE code=?').get(str(code).toUpperCase());
  if (!att) return res.status(404).json({ error: 'Código o asistente no encontrado' });
  if (undo) {
    db.prepare('UPDATE attendees SET checked_in_at=NULL WHERE id=?').run(att.id);
  } else if (att.checked_in_at) {
    return res.status(409).json({ error: 'Ya hizo check-in', attendee: att });
  } else {
    db.prepare("UPDATE attendees SET checked_in_at=datetime('now','localtime') WHERE id=?").run(att.id);
  }
  res.json(db.prepare('SELECT * FROM attendees WHERE id=?').get(att.id));
}));

// ---------- QR ----------
app.get('/api/attendees/:id/qr.svg', wrap(async (req, res) => {
  const att = db.prepare('SELECT code FROM attendees WHERE id=?').get(req.params.id);
  if (!att) return res.status(404).end();
  const svg = await QRCode.toString(att.code, { type: 'svg', margin: 1, width: 240 });
  res.type('image/svg+xml').send(svg);
}));

// ---------- Reportes ----------
app.get('/api/reports', wrap((req, res) => {
  const events = db.prepare(`${EVENT_SELECT} ORDER BY e.date DESC`).all().map((e) => ({
    ...e,
    attendance_rate: e.registered ? Math.round((e.checked_in / e.registered) * 100) : 0,
    occupancy: e.capacity ? Math.round((e.registered / e.capacity) * 100) : null,
  }));
  const totals = events.reduce((t, e) => ({
    events: t.events + 1, registered: t.registered + e.registered, checked_in: t.checked_in + e.checked_in,
  }), { events: 0, registered: 0, checked_in: 0 });
  res.json({ totals, events });
}));

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
app.get('/api/events/:id/export.csv', wrap((req, res) => {
  const ev = db.prepare('SELECT * FROM events WHERE id=?').get(req.params.id);
  if (!ev) return res.status(404).end();
  const rows = db.prepare('SELECT * FROM attendees WHERE event_id=? ORDER BY name COLLATE NOCASE').all(ev.id);
  const head = ['Nombre', 'Correo', 'Teléfono', 'Empresa', 'Código', 'Registrado', 'Check-in'];
  const lines = [head, ...rows.map((a) => [a.name, a.email, a.phone, a.company, a.code, a.created_at, a.checked_in_at || ''])]
    .map((r) => r.map(csvCell).join(',')).join('\r\n');
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="evento-${ev.id}.csv"`,
  }).send('\ufeff' + lines); // BOM para que Excel respete los acentos
}));

app.listen(PORT, () => console.log(`Control de registro en http://localhost:${PORT}`));
