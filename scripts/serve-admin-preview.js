'use strict';

/**
 * Локальный просмотр админки / базы знаний без WhatsApp.
 *   node scripts/serve-admin-preview.js
 */
require('dotenv').config();

const express = require('express');
const { setupAdminPanel } = require('../admin-panel');
const { registerAdminRoutes } = require('../admin-api');
const { listManagersPublic } = require('../managers-auth');

const PORT = parseInt(process.env.BOT_PORT || process.env.PORT || '3001', 10);
const app = express();
app.use(express.json({ limit: '2mb' }));

registerAdminRoutes(app, {
  botReady: false,
  waWatchState: 'preview',
  currentQr: null,
  accountInfo: null,
  client: null,
});

setupAdminPanel(app);

app.listen(PORT, '0.0.0.0', () => {
  const managers = listManagersPublic();
  console.log(`ADMIN_PREVIEW_READY http://127.0.0.1:${PORT}/`);
  console.log(`Managers: ${managers.map((m) => m.name).join(', ')}`);
  console.log('После входа: База знаний → Объекты');
});
