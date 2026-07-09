import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';

loadEnvFiles();

export function getEnv(name: string, fallback: string) {
  return process.env[name] || fallback;
}

export function getEnvNumber(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

export function getBackendPort() {
  return getEnvNumber('PORT', 3000);
}

export function getFrontendOrigins() {
  return getEnv('FRONTEND_ORIGIN', 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function getPublicBackendUrl() {
  return getEnv('PUBLIC_BACKEND_URL', `http://localhost:${getBackendPort()}`)
    .replace(/\/+$/, '');
}

export function getSubtitleServiceUrl() {
  return getEnv('SUBTITLE_SERVICE_URL', 'http://localhost:8000').replace(
    /\/+$/,
    '',
  );
}

export function getSubtitleSpeedMode() {
  const mode = getEnv('SUBTITLE_SPEED_MODE', 'fast_cpu').toLowerCase();

  return mode === 'quality' ? 'quality' : 'fast_cpu';
}

export function getStorageDir() {
  return resolve(getEnv('STORAGE_DIR', join(process.cwd(), '..', 'storage')));
}

export function getTempUploadDir() {
  return resolve(
    getEnv('TEMP_UPLOAD_DIR', join(process.cwd(), '..', 'temp-uploads')),
  );
}

export function getDataDir() {
  return resolve(getEnv('DATA_DIR', join(process.cwd(), '..', 'data')));
}

export function getRetentionDays() {
  return Math.max(0, getEnvNumber('RETENTION_DAYS', 7));
}

function loadEnvFiles() {
  const shellEnvKeys = new Set(Object.keys(process.env));

  loadEnvFile(join(process.cwd(), '..', '.env'), shellEnvKeys);
  loadEnvFile(join(process.cwd(), '.env'), shellEnvKeys);
}

function loadEnvFile(filePath: string, shellEnvKeys: Set<string>) {
  if (!existsSync(filePath)) {
    return;
  }

  const content = readFileSync(filePath, 'utf8');

  for (const line of content.split(/\r?\n/)) {
    const trimmedLine = line.trim();

    if (!trimmedLine || trimmedLine.startsWith('#')) {
      continue;
    }

    const separatorIndex = trimmedLine.indexOf('=');

    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmedLine.slice(0, separatorIndex).trim();
    const value = parseEnvValue(trimmedLine.slice(separatorIndex + 1).trim());

    if (!key || shellEnvKeys.has(key)) {
      continue;
    }

    process.env[key] = value;
  }
}

function parseEnvValue(value: string) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
}
