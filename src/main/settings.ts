import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { DEFAULT_MODEL } from '../core/ai/claude';

export interface AppSettings {
  claudeModel: string;
  serverFallback: boolean;
  figmaTestFileUrl: string;
  tolerancePx: number;
  maxPages: number;
  includeWebkit: boolean;
  devFixtures: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  claudeModel: DEFAULT_MODEL,
  serverFallback: true,
  figmaTestFileUrl: '',
  tolerancePx: 1,
  maxPages: 40,
  includeWebkit: true,
  devFixtures: false,
};

export type SecretName = 'anthropicKey' | 'figmaToken';
export type SecretStatus = 'stored' | 'session' | 'none';

export class SettingsStore {
  private file: string;
  private secretsFile: string;
  settings: AppSettings;
  private session = new Map<SecretName, string>();

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'settings.json');
    this.secretsFile = path.join(dir, 'secrets.bin.json');
    try { this.settings = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; } catch { this.settings = { ...DEFAULT_SETTINGS }; }
  }

  save(patch: Partial<AppSettings>) {
    const clean: Partial<AppSettings> = {};
    for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[]) if (k in patch && typeof patch[k] === typeof DEFAULT_SETTINGS[k]) (clean as Record<string, unknown>)[k] = patch[k];
    if (clean.tolerancePx !== undefined) clean.tolerancePx = Math.min(20, Math.max(0, clean.tolerancePx));
    if (clean.maxPages !== undefined) clean.maxPages = Math.min(500, Math.max(1, Math.round(clean.maxPages)));
    this.settings = { ...this.settings, ...clean };
    fs.writeFileSync(this.file, JSON.stringify(this.settings, null, 2));
    return this.settings;
  }

  /** OS credential protection (DPAPI on Windows, Keychain on macOS, libsecret on Linux). */
  get secureAvailable(): boolean { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } }

  private readEncrypted(): Record<string, string> { try { return JSON.parse(fs.readFileSync(this.secretsFile, 'utf8')); } catch { return {}; } }

  setSecret(name: SecretName, value: string, sessionOnly: boolean) {
    const v = value.trim();
    if (!v) throw new Error('Value is empty.');
    this.clearSecret(name);
    if (sessionOnly || !this.secureAvailable) { this.session.set(name, v); return this.status(name); }
    const all = this.readEncrypted();
    all[name] = safeStorage.encryptString(v).toString('base64');
    fs.writeFileSync(this.secretsFile, JSON.stringify(all), { mode: 0o600 });
    return this.status(name);
  }

  getSecret(name: SecretName): string | null {
    if (this.session.has(name)) return this.session.get(name)!;
    const enc = this.readEncrypted()[name];
    if (!enc || !this.secureAvailable) return null;
    try { return safeStorage.decryptString(Buffer.from(enc, 'base64')); } catch { return null; }
  }

  clearSecret(name: SecretName) {
    this.session.delete(name);
    const all = this.readEncrypted();
    if (name in all) { delete all[name]; fs.writeFileSync(this.secretsFile, JSON.stringify(all), { mode: 0o600 }); }
  }

  status(name: SecretName): SecretStatus {
    if (this.session.has(name)) return 'session';
    return this.readEncrypted()[name] ? 'stored' : 'none';
  }
}
