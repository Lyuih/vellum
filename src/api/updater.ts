// In-app auto-update wrapper powered by Tauri 2 updater + process plugins (GitHub Releases).

import type { DownloadEvent, Update } from '@tauri-apps/plugin-updater';
import { isTauriRuntime } from './bridge';

export interface AvailableUpdate {
  raw: Update;
  currentVersion: string;
  version: string;
  notes: string;
  date?: string;
}

export interface UpdateProgress {
  phase: 'downloading' | 'installing';
  downloaded: number;
  total: number | null;
  percent: number | null;
}

export async function getAppVersion(): Promise<string> {
  if (!isTauriRuntime()) return 'dev';
  try {
    const { getVersion } = await import('@tauri-apps/api/app');
    return await getVersion();
  } catch {
    return '0.1.x';
  }
}

/** Query configured GitHub Releases `latest.json` endpoint; returns null when already up to date. */
export async function checkForAppUpdate(): Promise<AvailableUpdate | null> {
  if (!isTauriRuntime()) return null;
  const { check } = await import('@tauri-apps/plugin-updater');
  const update = await check({ timeout: 15000 });
  if (!update) return null;
  return {
    raw: update,
    currentVersion: update.currentVersion,
    version: update.version,
    notes: (update.body || '').trim(),
    date: update.date,
  };
}

/** Download signed installer, verify signature, install in passive mode, and relaunch Vellum. */
export async function installAppUpdate(
  avail: AvailableUpdate,
  onProgress?: (p: UpdateProgress) => void,
): Promise<void> {
  let total: number | null = null;
  let downloaded = 0;

  await avail.raw.downloadAndInstall((ev: DownloadEvent) => {
    if (ev.event === 'Started') {
      total = ev.data.contentLength ?? null;
      downloaded = 0;
      onProgress?.({ phase: 'downloading', downloaded: 0, total, percent: total ? 0 : null });
    } else if (ev.event === 'Progress') {
      downloaded += ev.data.chunkLength;
      const percent = total && total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
      onProgress?.({ phase: 'downloading', downloaded, total, percent });
    } else if (ev.event === 'Finished') {
      onProgress?.({ phase: 'installing', downloaded, total, percent: 100 });
    }
  });

  onProgress?.({ phase: 'installing', downloaded, total, percent: 100 });
  const { relaunch } = await import('@tauri-apps/plugin-process');
  await relaunch();
}

export async function releaseUpdateHandle(avail: AvailableUpdate | null): Promise<void> {
  if (!avail) return;
  try {
    await avail.raw.close();
  } catch {
    // ignore already closed resource
  }
}
