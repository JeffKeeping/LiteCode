export interface GithubReleaseAsset {
  name: string;
  size: number;
  browser_download_url: string;
}

export interface GithubLatestRelease {
  tag_name: string;
  html_url: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GithubReleaseAsset[];
}

/**
 * Pure SemVer comparator (e.g. "v0.2.10" vs "0.2.9" -> 1).
 * Returns > 0 if remote > current, 0 if equal, < 0 if remote < current.
 */
export function compareSemver(remote: string, current: string): number {
  const parse = (v: string): [number, number, number] => {
    const clean = String(v ?? '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]!;
    const parts = clean.split('.').map((p) => Number.parseInt(p, 10) || 0);
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  };
  const [aMaj, aMin, aPat] = parse(remote);
  const [bMaj, bMin, bPat] = parse(current);
  if (aMaj !== bMaj) return aMaj - bMaj;
  if (aMin !== bMin) return aMin - bMin;
  return aPat - bPat;
}

export function selectPlatformReleaseAsset(
  assets: readonly GithubReleaseAsset[],
  isPortable: boolean,
  platform: NodeJS.Platform = process.platform
): GithubReleaseAsset | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  if (platform === 'win32') {
    if (isPortable) {
      return (
        assets.find((a) => /portable.*\.exe$/i.test(a.name)) ??
        assets.find((a) => /setup.*\.exe$/i.test(a.name)) ??
        assets.find((a) => /\.exe$/i.test(a.name)) ??
        null
      );
    }
    return (
      assets.find((a) => /setup.*\.exe$/i.test(a.name)) ??
      assets.find((a) => /portable.*\.exe$/i.test(a.name)) ??
      assets.find((a) => /\.exe$/i.test(a.name)) ??
      null
    );
  }
  if (platform === 'darwin') {
    return assets.find((a) => /\.(dmg|zip)$/i.test(a.name)) ?? null;
  }
  return assets.find((a) => /\.(AppImage|deb)$/i.test(a.name)) ?? null;
}
