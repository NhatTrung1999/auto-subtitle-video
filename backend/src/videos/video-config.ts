import { join, resolve } from 'path';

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
