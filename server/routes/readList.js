// POST /api/products/read-list: se monta en app.js antes del límite JSON global.
const express = require('express');
const { getDb } = require('../db/database');
const { asyncHandler } = require('../lib/asyncHandler');
const { businessToday } = require('../lib/businessDay');
const { askModel, cleanItems } = require('../lib/readList');
const { requireAuth, requireOwner } = require('../middleware/auth');
const { enterpriseOnly } = require('../middleware/plan');

const MAX_TEXT = 6000;
// Deja sitio al texto dentro de los 4 MB del cuerpo (Vercel corta en 4,5 MB).
const MAX_IMAGE_CHARS = 3_900_000;
const IMAGE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

const readList = asyncHandler(async (req, res) => {
  const { images = [], text = '' } = req.body || {};
  const bad = (error) => res.status(400).json({ error });
  if (!Array.isArray(images) || images.length > 3) return bad('Envía como máximo 3 fotos');
  if (!images.every((i) => typeof i === 'string' && IMAGE.test(i))) return bad('Las fotos deben ser JPG, PNG o WEBP');
  if (images.reduce((sum, i) => sum + i.length, 0) > MAX_IMAGE_CHARS) return bad('Las fotos pesan demasiado');
  if (typeof text !== 'string' || text.length > MAX_TEXT) return bad(`El texto no puede pasar de ${MAX_TEXT} caracteres`);
  if (!images.length && !text.trim()) return bad('Envía una foto o pega la lista');

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'La lectura automática no está configurada' });

  const db = getDb();
  const limit = Math.floor(Number(process.env.AI_READS_PER_DAY || 30));
  // Una sola sentencia: peticiones en paralelo no pueden pasarse del tope.
  const used = limit > 0 ? (await db.execute({
    sql: `INSERT INTO ai_reads (user_id, day, reads) VALUES (?, ?, 1)
          ON CONFLICT (user_id, day) DO UPDATE SET reads = reads + 1 WHERE reads < ?
          RETURNING reads`,
    args: [req.userId, businessToday(), limit],
  })).rows[0] : null;
  if (!used) return res.status(429).json({ error: 'Llegaste al límite de lecturas de hoy. Mañana puedes seguir.' });

  const catalog = (await db.execute({ sql: 'SELECT id, name, unit, pack_size FROM products WHERE user_id = ?', args: [req.userId] })).rows;
  let raw;
  try {
    raw = await askModel({ apiKey, model: process.env.GROQ_VISION_MODEL || undefined, images, text: text.trim(), catalog });
  } catch (error) {
    console.error('read-list:', error.message);
    return res.status(502).json({ error: 'No se pudo leer la lista. Inténtalo de nuevo.' });
  }
  res.json({ items: cleanItems(raw, catalog), remaining: Math.max(0, limit - Number(used.reads)) });
});

module.exports = [
  requireAuth,
  requireOwner,
  enterpriseOnly('Cargar mercancía con foto o lista es parte del plan Enterprise'),
  express.json({ limit: '4mb' }),
  (err, req, res, next) => (err.type === 'entity.parse.failed' ? res.status(400).json({ error: 'Petición inválida' }) : next(err)),
  readList,
];
