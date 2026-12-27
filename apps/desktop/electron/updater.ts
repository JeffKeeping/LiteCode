import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { shell } from 'electron';
import {
  compareSemver,
  selectPlatformReleaseAsset,
  type GithubLatestRelease,
  type GithubReleaseAsset,
} from '@lite-agent/host-rpc';

export { compareSemver, selectPlatformReleaseAsset, type GithubLatestRelease, type GithubReleaseAsset };

export type AppUpdateStatus = 'idle' | 'available' | 'downloading' | 'ready' | 'error';

export interface AppUpdateState {
  status: AppUpdateStatus;
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  assetName?: string;
  assetSizeBytes?: number;
  downloadUrl?: string;
  downloadedBytes?: number;
  progressPercent?: number;
  downloadedFilePath?: string;
  error?: string;
  checkedAt?: number;
}

/**
 * Round-13 Item 3: Native GitHub Releases Auto-Updater for Lite Agent.
 * - Quietly checks latest GitHub Release after startup delay & periodic interval
 * - Streams Windows Setup / Portable installer with live progress without blocking UI
 * - Supports one-click install & restart (guarded by active-task quit check)
 */
export class GitHubReleaseUpdater {
  private readonly repo: string;
  private readonly currentVersion: string;
  private readonly isPortable: boolean;
  private readonly onStateChange: (state: AppUpdateState) => void;
  private state: AppUpdateState;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private downloadAbort: AbortController | null = null;

  constructor(options: {
    repo?: string;
    currentVersion: string;
    onStateChange: (state: AppUpdateState) => void;
  }) {
    this.repo = options.repo ?? 'JeffKeeping/lite-agent';
    this.currentVersion = options.currentVersion;
    this.isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
    this.onStateChange = options.onStateChange;
    this.state = {
      status: 'idle',
      currentVersion: this.currentVersion,
    };
  }

  getState(): AppUpdateState {
    return { ...this.state };
  }

  private emit(next: AppUpdateState): void {
    this.state = next;
    this.onStateChange({ ...next });
  }

  startBackgroundChecks(): void {
    if (process.env.LITE_AGENT_DISABLE_AUTO_UPDATE === '1') return;
    this.stop();
    // Delay initial check by 6s so startup & first-screen paint stay 100% uncontested
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      void this.checkForUpdates();
      this.pollTimer = setInterval(() => {
        void this.checkForUpdates();
      }, 4 * 60 * 60 * 1000);
    }, 6000);
  }

  stop(): void {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.downloadAbort?.abort();
    this.downloadAbort = null;
  }

  async checkForUpdates(): Promise<AppUpdateState> {
    if (this.state.status === 'downloading' || this.state.status === 'ready') {
      return this.getState();
    }
    try {
      const url = `https://api.github.com/repos/${this.repo}/releases/latest`;
      const resp = await fetch(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Lite-Agent/${this.currentVersion}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!resp.ok) {
        return this.getState();
      }
      const release = (await resp.json()) as GithubLatestRelease;
      if (!release || release.draft || !release.tag_name) {
        return this.getState();
      }

      const latestVersion = release.tag_name.replace(/^v/i, '');
      if (compareSemver(latestVersion, this.currentVersion) <= 0) {
        this.emit({
          status: 'idle',
          currentVersion: this.currentVersion,
          latestVersion,
          checkedAt: Date.now(),
        });
        return this.getState();
      }

      const asset = selectPlatformReleaseAsset(release.assets ?? [], this.isPortable);
      this.emit({
        status: 'available',
        currentVersion: this.currentVersion,
        latestVersion,
        releaseUrl: release.html_url,
        releaseNotes: release.body?.slice(0, 1200),
        assetName: asset?.name,
        assetSizeBytes: asset?.size,
        downloadUrl: asset?.browser_download_url,
        checkedAt: Date.now(),
      });
      return this.getState();
    } catch {
      // Silently ignore offline/network errors without polluting the UI
      return this.getState();
    }
  }

  async downloadUpdate(): Promise<AppUpdateState> {
    if (this.state.status === 'downloading') return this.getState();
    if (this.state.status === 'ready' && this.state.downloadedFilePath && fs.existsSync(this.state.downloadedFilePath)) {
      return this.getState();
    }
    const { downloadUrl, assetName, latestVersion, releaseUrl } = this.state;
    if (!downloadUrl || !assetName) {
      if (releaseUrl) {
        void shell.openExternal(releaseUrl);
      }
      return this.getState();
    }

    const updateDir = path.join(os.tmpdir(), 'lite-agent-updates', latestVersion || 'latest');
    fs.mkdirSync(updateDir, { recursive: true });
    const targetPath = path.join(updateDir, path.basename(assetName));
    const partPath = `${targetPath}.part`;

    this.downloadAbort?.abort();
    const ctrl = new AbortController();
    this.downloadAbort = ctrl;

    this.emit({
      ...this.state,
      status: 'downloading',
      downloadedBytes: 0,
      progressPercent: 0,
      error: undefined,
    });

    try {
      const resp = await fetch(downloadUrl, {
        headers: { 'User-Agent': `Lite-Agent/${this.currentVersion}` },
        redirect: 'follow',
        signal: ctrl.signal,
      });
      if (!resp.ok || !resp.body) {
        throw new Error(`HTTP ${resp.status}`);
      }

      const headerLen = Number(resp.headers.get('content-length') ?? 0);
      const totalBytes = headerLen > 0 ? headerLen : (this.state.assetSizeBytes ?? 0);

      const writer = fs.createWriteStream(partPath);
      const reader = resp.body.getReader();
      let downloaded = 0;
      let lastEmitAt = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            downloaded += value.byteLength;
            if (!writer.write(Buffer.from(value))) {
              await new Promise<void>((res) => writer.once('drain', res));
            }
            const now = Date.now();
            if (now - lastEmitAt >= 180) {
              lastEmitAt = now;
              const pct =
                totalBytes > 0 ? Math.min(99, Math.floor((downloaded / totalBytes) * 100)) : 0;
              this.emit({
                ...this.state,
                status: 'downloading',
                downloadedBytes: downloaded,
                assetSizeBytes: totalBytes || downloaded,
                progressPercent: pct,
              });
            }
          }
        }
      } finally {
        await new Promise<void>((res) => writer.end(() => res()));
      }

      const finalStat = fs.statSync(partPath);
      if (finalStat.size < 1024 * 1024) {
        throw new Error('Downloaded installer appears incomplete');
      }
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
      fs.renameSync(partPath, targetPath);

      this.emit({
        ...this.state,
        status: 'ready',
        downloadedBytes: finalStat.size,
        assetSizeBytes: finalStat.size,
        progressPercent: 100,
        downloadedFilePath: targetPath,
      });
      return this.getState();
    } catch (err) {
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // ignore
      }
      this.emit({
        ...this.state,
        status: 'available',
        progressPercent: undefined,
        error: err instanceof Error ? err.message : String(err),
      });
      return this.getState();
    } finally {
      if (this.downloadAbort === ctrl) {
        this.downloadAbort = null;
      }
    }
  }

  launchDownloadedInstaller(): boolean {
    const filePath = this.state.downloadedFilePath;
    if (!filePath || !fs.existsSync(filePath)) {
      if (this.state.releaseUrl) {
        void shell.openExternal(this.state.releaseUrl);
      }
      return false;
    }
    try {
      if (process.platform === 'win32') {
        if (this.isPortable || /portable/i.test(path.basename(filePath))) {
          // For portable single-file EXE, reveal in Explorer so user can replace cleanly
          shell.showItemInFolder(filePath);
          return true;
        }
        // Launch NSIS Setup EXE detached so app can quit cleanly and installer upgrades seamlessly
        const child = spawn(filePath, [], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        return true;
      }
      void shell.openPath(filePath);
      return true;
    } catch {
      shell.showItemInFolder(filePath);
      return true;
    }
  }
}
