#!/usr/bin/env node
'use strict';

// Prueba la lectura contra Groq de verdad, sin tocar ninguna base de datos.
// Uso: GROQ_API_KEY=... node scripts/probe-read-list.js factura.jpg|lista.txt
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const { askModel, cleanItems } = require('../lib/readList');

const catalog = [
  { id: 1, name: 'Refresco de cola 1.5 L', unit: null },
  { id: 2, name: 'Cerveza Cristal lata 355 ml', unit: null },
  { id: 3, name: 'Aceite de girasol 1 L', unit: null },
  { id: 4, name: 'Pollo', unit: 'lb' },
  { id: 5, name: 'Arroz', unit: 'kg' },
];

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Uso: node scripts/probe-read-list.js <foto.jpg|png|webp | lista.txt>');
  if (!process.env.GROQ_API_KEY) throw new Error('Falta GROQ_API_KEY');
  const ext = path.extname(file).slice(1).toLowerCase();
  const type = { jpg: 'jpeg', jpeg: 'jpeg', png: 'png', webp: 'webp' }[ext];
  if (!type && ext !== 'txt') throw new Error('Solo .jpg, .png, .webp o .txt');
  const input = type
    ? { images: [`data:image/${type};base64,${fs.readFileSync(file).toString('base64')}`] }
    : { text: fs.readFileSync(file, 'utf8') };
  const raw = await askModel({ apiKey: process.env.GROQ_API_KEY, model: process.env.GROQ_VISION_MODEL || undefined, catalog, ...input });
  console.log(JSON.stringify(cleanItems(raw, catalog), null, 2));
}

main().catch((error) => { console.error('ERROR:', error.message); process.exit(1); });
