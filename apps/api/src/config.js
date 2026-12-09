'use strict';

const fs = require('node:fs');
const path = require('node:path');

function loadLocalEnv() {
  if (process.env.NODE_ENV === 'production') return;
  const file = path.resolve(__dirname, '..', '.env.local');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || Object.hasOwn(process.env, match[1])) continue;
    process.env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
}

function validateProductionEnv() {
  if (!process.env.APP_SECRET || !process.env.MEDIA_SECRET) {
    throw new Error('Set APP_SECRET and MEDIA_SECRET in apps/api/.env.local or the deployment environment.');
  }
  if (process.env.NODE_ENV !== 'production') return;
  const required = ['HOSPITAL_ADMIN_EMAIL', 'HOSPITAL_ADMIN_PASSWORD', 'APP_SECRET', 'MEDIA_SECRET', 'CORS_ORIGINS'];
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length) throw new Error(`Missing required production environment variables: ${missing.join(', ')}`);
  if (process.env.HOSPITAL_ADMIN_PASSWORD.length < 16) throw new Error('HOSPITAL_ADMIN_PASSWORD must be at least 16 characters in production.');
  if (process.env.APP_SECRET.length < 32) throw new Error('APP_SECRET must be at least 32 characters in production.');
  if (process.env.MEDIA_SECRET.length < 24) throw new Error('MEDIA_SECRET must be at least 24 characters in production.');
  if (process.env.ALLOW_SYNTHETIC_DATA === 'true') throw new Error('Synthetic trial data must not be enabled in production.');
}

module.exports = { loadLocalEnv, validateProductionEnv };
