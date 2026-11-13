// Model-credential storage for the desktop surface (RFC 0019 D9, ADR 0008 §5).
//
// The renderer never holds the model key except for the instant the setup form
// hands it to the main process over IPC; this module is the only code that ever
// persists it. Two storage classes:
//
//   * safeStorage (Electron/OS keychain) — the key is encrypted before it touches
//     disk. On Linux, `getSelectedStorageBackend() === "basic_text"` means the
//     "keychain" is Chromium's hardcoded basic store: still ciphertext at rest,
//     but not an OS secret service. That case is reported as
//     `encrypted-storage-weak` instead of pretending it is a keychain.
//   * plaintext 0600 fallback — only when safeStorage reports no usable backend at
//     all (some Linux/container environments). The file is chmod 0600 and carries
//     `encrypted-storage-unavailable`, because a weaker door must not look like a
//     strong one.
//
// Invariants:
//   * the API key never appears in an error message or a log line — callers log
//     only `{ provider, encryption, warning }`;
//   * every failure path returns null (load) / throws a fixed sentence (save), so
//     there is no string interpolation of secret material anywhere;
//   * dependencies are injected (`{ safeStorage, filePath }`) so both storage
//     classes are unit-testable without an Electron runtime or a real keychain.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/** Providers the first-run screen offers (ids match src/harness/modelAdapter.ts). */
export const SETUP_PROVIDERS = ["deepseek", "commandcode"] as const;
export type SetupProvider = (typeof SETUP_PROVIDERS)[number];

export function isSetupProvider(value: unknown): value is SetupProvider {
  return (
    typeof value === "string" &&
    (SETUP_PROVIDERS as readonly string[]).includes(value)
  );
}

/** Where the key is stored, and how strong that storage is. */
export type SecretEncryption =
  | "os-keychain"
  | "weak-ciphertext"
  | "plaintext-0600";
export type SecretWarning =
  | "encrypted-storage-unavailable"
  | "encrypted-storage-weak";

export interface SecretStorageStatus {
  readonly encryption: SecretEncryption;
  /** Present when the encryption is weaker than the caller might assume. */
  readonly warning?: SecretWarning;
}

export interface ModelCredentials {
  readonly provider: SetupProvider;
  readonly apiKey: string;
}

export interface SavedSecret extends SecretStorageStatus {
  readonly provider: SetupProvider;
  readonly updatedAt: string;
}

export interface LoadedSecret extends SavedSecret {
  readonly apiKey: string;
}

/** The subset of Electron's safeStorage this module uses (async API). */
export interface SafeStorageAdapter {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(
    encrypted: Buffer,
  ): Promise<{ result: string; shouldReEncrypt: boolean }>;
  /** Linux only; absent on Windows/macOS. */
  getSelectedStorageBackend?(): string;
}

export interface SecretStoreDeps {
  readonly safeStorage: SafeStorageAdapter;
  /** Absolute path of the credential file (inside `app.getPath("userData")`). */
  readonly filePath: string;
  /** Injected so tests do not depend on the host OS (defaults to process.platform). */
  readonly platform?: NodeJS.Platform;
}

/** Shape of the credential file on disk. Never logged; never returned to a renderer. */
interface StoredCredentialFileV1 {
  readonly version: 1;
  readonly provider: SetupProvider;
  readonly storage: "safeStorage" | "plaintext";
  /** base64 of the safeStorage blob; present iff storage === "safeStorage". */
  readonly encrypted?: string;
  /** Present iff storage === "plaintext". */
  readonly plaintext?: string;
  readonly updatedAt: string;
}

const STORAGE_FILE_NAME = "model-credentials.json";
const WEAK_LINUX_BACKEND = "basic_text";

/** `<userData>/model-credentials.json`. */
export function resolveSecretFilePath(userDataDir: string): string {
  return path.join(userDataDir, STORAGE_FILE_NAME);
}

/** `{ encryption, warning }` for "what would a save do right now". */
export async function getSecretStorageStatus(
  deps: SecretStoreDeps,
): Promise<SecretStorageStatus> {
  let available = false;
  try {
    available = await deps.safeStorage.isAsyncEncryptionAvailable();
  } catch {
    available = false;
  }
  if (!available) {
    return {
      encryption: "plaintext-0600",
      warning: "encrypted-storage-unavailable",
    };
  }

  let backend: string | undefined;
  try {
    backend = deps.safeStorage.getSelectedStorageBackend?.();
  } catch {
    backend = undefined;
  }
  if (
    (deps.platform ?? process.platform) === "linux" &&
    backend === WEAK_LINUX_BACKEND
  ) {
    return { encryption: "weak-ciphertext", warning: "encrypted-storage-weak" };
  }
  return { encryption: "os-keychain" };
}

/** Provider + presence + storage class, for the setup screen. Contains no key. */
export async function describeStoredConfig(deps: SecretStoreDeps): Promise<{
  provider: SetupProvider | null;
  hasApiKey: boolean;
  storage: SecretStorageStatus;
}> {
  const stored = await loadModelKey(deps);
  const storage: SecretStorageStatus = stored
    ? {
        encryption: stored.encryption,
        ...(stored.warning ? { warning: stored.warning } : {}),
      }
    : await getSecretStorageStatus(deps);
  return {
    provider: stored?.provider ?? null,
    hasApiKey: stored !== null,
    storage,
  };
}

/** Persist provider + key. Returns storage metadata only — never the key. */
export async function saveModelKey(
  deps: SecretStoreDeps,
  credentials: ModelCredentials,
): Promise<SavedSecret> {
  if (!isSetupProvider(credentials.provider)) {
    throw new Error("unsupported model provider");
  }
  const apiKey = credentials.apiKey.trim();
  if (apiKey.length === 0) {
    throw new Error("API key is required");
  }

  const status = await getSecretStorageStatus(deps);
  const updatedAt = new Date().toISOString();
  const base = {
    version: 1 as const,
    provider: credentials.provider,
    updatedAt,
  };

  let record: StoredCredentialFileV1;
  if (status.encryption === "plaintext-0600") {
    // Documented degradation: only reached when safeStorage has no usable
    // backend. The file is 0600 and the caller surfaces the warning.
    record = { ...base, storage: "plaintext", plaintext: apiKey };
  } else {
    let encrypted: Buffer;
    try {
      encrypted = await deps.safeStorage.encryptStringAsync(apiKey);
    } catch {
      // Fixed sentence: the underlying error could carry secret material.
      throw new Error("failed to encrypt the model key");
    }
    record = {
      ...base,
      storage: "safeStorage",
      encrypted: encrypted.toString("base64"),
    };
  }

  writeCredentialFile(deps.filePath, JSON.stringify(record));
  return { provider: credentials.provider, updatedAt, ...status };
}

/**
 * Read the stored key, or null when there is nothing usable.
 *
 * Missing, unreadable, corrupt and undecryptable all return null: the caller's
 * only sane response is to show the setup screen again, and a thrown error would
 * turn "reinstall the key" into a startup crash. The category is deliberately
 * not included in any message (the ciphertext is the only untrusted input here).
 */
export async function loadModelKey(
  deps: SecretStoreDeps,
): Promise<LoadedSecret | null> {
  let raw: string;
  try {
    raw = readFileSync(deps.filePath, "utf8");
  } catch {
    return null;
  }

  let record: StoredCredentialFileV1;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredCredentialFileV1>;
    if (
      parsed.version !== 1 ||
      !isSetupProvider(parsed.provider) ||
      (parsed.storage !== "safeStorage" && parsed.storage !== "plaintext") ||
      typeof parsed.updatedAt !== "string"
    ) {
      return null;
    }
    record = parsed as StoredCredentialFileV1;
  } catch {
    return null;
  }

  if (record.storage === "plaintext") {
    if (typeof record.plaintext !== "string" || record.plaintext.length === 0)
      return null;
    // Report the file's actual class, not today's capability: a plaintext file
    // stays plaintext until it is written again.
    return {
      provider: record.provider,
      apiKey: record.plaintext,
      updatedAt: record.updatedAt,
      encryption: "plaintext-0600",
      warning: "encrypted-storage-unavailable",
    };
  }

  if (typeof record.encrypted !== "string" || record.encrypted.length === 0)
    return null;
  try {
    const decrypted = await deps.safeStorage.decryptStringAsync(
      Buffer.from(record.encrypted, "base64"),
    );
    if (typeof decrypted.result !== "string" || decrypted.result.length === 0)
      return null;
    const status = await getSecretStorageStatus(deps);
    return {
      provider: record.provider,
      apiKey: decrypted.result,
      updatedAt: record.updatedAt,
      ...status,
    };
  } catch {
    return null;
  }
}

/** Delete the stored credential file, if any. */
export function clearModelKey(deps: Pick<SecretStoreDeps, "filePath">): void {
  rmSync(deps.filePath, { force: true });
}

/** Whether a credential file exists at all (presence only; never parsed). */
export function hasStoredCredentialFile(
  deps: Pick<SecretStoreDeps, "filePath">,
): boolean {
  return existsSync(deps.filePath);
}

/**
 * Safe summary for logs/IPC: no key, no ciphertext, no file contents.
 * Exists so call sites have an obvious thing to log instead of the result object.
 */
export function describeSecretSummary(
  secret: Pick<SavedSecret, "provider" | "encryption" | "warning">,
): {
  provider: SetupProvider;
  encryption: SecretEncryption;
  warning?: SecretWarning;
} {
  return {
    provider: secret.provider,
    encryption: secret.encryption,
    ...(secret.warning ? { warning: secret.warning } : {}),
  };
}

function writeCredentialFile(filePath: string, contents: string): void {
  const directory = path.dirname(filePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.tmp`;
  writeFileSync(temporary, contents, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(temporary, 0o600);
  } catch {
    // Windows has no POSIX mode bits; the ACL of userData is the protection there.
  }
  try {
    renameSync(temporary, filePath);
  } catch {
    // rename() over an existing file can fail on Windows; fall back to a direct
    // write (still 0600 on POSIX).
    writeFileSync(filePath, contents, { encoding: "utf8", mode: 0o600 });
    rmSync(temporary, { force: true });
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Same Windows note as above.
  }
}

/** File mode for diagnostics/tests; undefined when the file does not exist. */
export function secretFileMode(
  deps: Pick<SecretStoreDeps, "filePath">,
): number | undefined {
  try {
    return statSync(deps.filePath).mode & 0o777;
  } catch {
    return undefined;
  }
}
