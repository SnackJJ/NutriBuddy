// Model-credential storage tests (RFC 0019 D9).
//
// Two storage classes, both driven through injected deps:
//   * safeStorage available (optionally the weak Linux basic_text backend) →
//     ciphertext on disk;
//   * safeStorage unavailable → documented plaintext-0600 fallback + warning.
//
// The Electron runtime is never imported: `SecretStoreDeps.safeStorage` is a
// plain interface, which is the whole reason it is injected.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  clearModelKey,
  describeSecretSummary,
  describeStoredConfig,
  getSecretStorageStatus,
  hasStoredCredentialFile,
  loadModelKey,
  resolveSecretFilePath,
  saveModelKey,
  secretFileMode,
  type SafeStorageAdapter,
  type SecretStoreDeps,
} from "../../desktop/secrets";

const API_KEY = "sk-unit-test-SECRET-0123456789";
const XOR_KEY = Buffer.from("nutribuddy-unit-test-key");

function xor(buffer: Buffer): Buffer {
  const output = Buffer.alloc(buffer.length);
  for (let index = 0; index < buffer.length; index += 1) {
    output[index] = buffer[index]! ^ XOR_KEY[index % XOR_KEY.length]!;
  }
  return output;
}

/** Reversible fake "keychain" — never a real cipher, only for assertions. */
function encryptingSafeStorage(
  backend = "gnome_libsecret",
): SafeStorageAdapter {
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (plainText: string) =>
      xor(Buffer.from(plainText, "utf8")),
    decryptStringAsync: async (encrypted: Buffer) => ({
      result: xor(encrypted).toString("utf8"),
      shouldReEncrypt: false,
    }),
    getSelectedStorageBackend: () => backend,
  };
}

function unavailableSafeStorage(): SafeStorageAdapter {
  return {
    isAsyncEncryptionAvailable: async () => false,
    encryptStringAsync: async () => {
      throw new Error("encryption must not be attempted when unavailable");
    },
    decryptStringAsync: async () => {
      throw new Error("decryption must not be attempted when unavailable");
    },
  };
}

const temporaryDirectories: string[] = [];

function makeDeps(
  safeStorage: SafeStorageAdapter,
  platform: NodeJS.Platform = "linux",
): SecretStoreDeps {
  const directory = mkdtempSync(path.join(os.tmpdir(), "nutribuddy-secrets-"));
  temporaryDirectories.push(directory);
  return {
    safeStorage,
    filePath: resolveSecretFilePath(directory),
    platform,
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const posixIt = process.platform === "win32" ? it.skip : it;

describe("safeStorage available", () => {
  it("encrypts the key on disk and round-trips it", async () => {
    const deps = makeDeps(encryptingSafeStorage("gnome_libsecret"));

    const status = await getSecretStorageStatus(deps);
    expect(status).toEqual({ encryption: "os-keychain" });

    const saved = await saveModelKey(deps, {
      provider: "deepseek",
      apiKey: API_KEY,
    });
    expect(saved).toMatchObject({
      provider: "deepseek",
      encryption: "os-keychain",
    });
    expect(saved.warning).toBeUndefined();

    const raw = readFileSync(deps.filePath, "utf8");
    expect(raw).not.toContain(API_KEY);
    expect(raw).not.toContain("sk-unit-test");

    const loaded = await loadModelKey(deps);
    expect(loaded).toMatchObject({
      provider: "deepseek",
      apiKey: API_KEY,
      encryption: "os-keychain",
    });

    const described = await describeStoredConfig(deps);
    expect(described).toEqual({
      provider: "deepseek",
      hasApiKey: true,
      storage: { encryption: "os-keychain" },
    });
    // The setup screen must never receive the key.
    expect(Object.prototype.hasOwnProperty.call(described, "apiKey")).toBe(
      false,
    );
  });

  posixIt("writes the credential file with mode 0600", async () => {
    const deps = makeDeps(encryptingSafeStorage());
    await saveModelKey(deps, { provider: "commandcode", apiKey: API_KEY });
    expect(secretFileMode(deps)).toBe(0o600);
    expect(statSync(deps.filePath).mode & 0o777).toBe(0o600);
  });

  it("reports the weak Linux basic_text backend as ciphertext with a warning", async () => {
    const deps = makeDeps(encryptingSafeStorage("basic_text"));

    expect(await getSecretStorageStatus(deps)).toEqual({
      encryption: "weak-ciphertext",
      warning: "encrypted-storage-weak",
    });

    const saved = await saveModelKey(deps, {
      provider: "deepseek",
      apiKey: API_KEY,
    });
    expect(saved.encryption).toBe("weak-ciphertext");
    expect(saved.warning).toBe("encrypted-storage-weak");

    const raw = readFileSync(deps.filePath, "utf8");
    expect(raw).not.toContain(API_KEY);
    const loaded = await loadModelKey(deps);
    expect(loaded?.apiKey).toBe(API_KEY);
    expect(loaded?.warning).toBe("encrypted-storage-weak");
  });

  it("treats a keychain-backed file on non-Linux as os-keychain", async () => {
    const deps = makeDeps(encryptingSafeStorage("basic_text"), "win32");
    expect(await getSecretStorageStatus(deps)).toEqual({
      encryption: "os-keychain",
    });
  });
});

describe("safeStorage unavailable (documented fallback)", () => {
  it("writes plaintext 0600 with the unavailable warning", async () => {
    const deps = makeDeps(unavailableSafeStorage());

    expect(await getSecretStorageStatus(deps)).toEqual({
      encryption: "plaintext-0600",
      warning: "encrypted-storage-unavailable",
    });

    const saved = await saveModelKey(deps, {
      provider: "commandcode",
      apiKey: API_KEY,
    });
    expect(saved).toMatchObject({
      provider: "commandcode",
      encryption: "plaintext-0600",
      warning: "encrypted-storage-unavailable",
    });

    const raw = readFileSync(deps.filePath, "utf8");
    expect(raw).toContain(API_KEY); // the documented degradation
    expect(secretFileMode(deps)).toBe(0o600);

    const loaded = await loadModelKey(deps);
    expect(loaded).toMatchObject({
      provider: "commandcode",
      apiKey: API_KEY,
      encryption: "plaintext-0600",
      warning: "encrypted-storage-unavailable",
    });
  });

  it("loads a plaintext file even if encryption would now be available", async () => {
    const plaintextDeps = makeDeps(unavailableSafeStorage());
    await saveModelKey(plaintextDeps, {
      provider: "deepseek",
      apiKey: API_KEY,
    });

    // Same file, but the injected storage now claims availability: the file's
    // own storage class wins for the warning, so the weak state is not hidden.
    const availableDeps: SecretStoreDeps = {
      ...makeDeps(encryptingSafeStorage()),
      filePath: plaintextDeps.filePath,
    };
    const loaded = await loadModelKey(availableDeps);
    expect(loaded?.encryption).toBe("plaintext-0600");
    expect(loaded?.warning).toBe("encrypted-storage-unavailable");
  });
});

describe("validation and failure handling", () => {
  it("rejects an empty key without writing anything", async () => {
    const deps = makeDeps(encryptingSafeStorage());
    await expect(
      saveModelKey(deps, { provider: "deepseek", apiKey: "   " }),
    ).rejects.toThrow("API key is required");
    expect(hasStoredCredentialFile(deps)).toBe(false);
  });

  it("rejects an unknown provider", async () => {
    const deps = makeDeps(encryptingSafeStorage());
    await expect(
      saveModelKey(deps, {
        provider: "not-a-provider" as unknown as "deepseek",
        apiKey: API_KEY,
      }),
    ).rejects.toThrow("unsupported model provider");
  });

  it("does not leak the key when encryption throws", async () => {
    const deps = makeDeps({
      ...encryptingSafeStorage(),
      encryptStringAsync: async () => {
        // An implementation that includes the plaintext in its error would leak
        // it to logs unless we replace the message wholesale.
        throw new Error(`native encryption failed for ${API_KEY}`);
      },
    });

    const rejection = await saveModelKey(deps, {
      provider: "deepseek",
      apiKey: API_KEY,
    }).catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    const message =
      rejection instanceof Error ? rejection.message : String(rejection);
    expect(message).toBe("failed to encrypt the model key");
    expect(message).not.toContain(API_KEY);
    expect(hasStoredCredentialFile(deps)).toBe(false);
  });

  it("returns null (no throw) when decryption fails", async () => {
    const deps = makeDeps({
      ...encryptingSafeStorage(),
      decryptStringAsync: async () => {
        throw new Error(`decrypt failed for ${API_KEY}`);
      },
    });
    await saveModelKey(deps, { provider: "deepseek", apiKey: API_KEY });
    await expect(loadModelKey(deps)).resolves.toBeNull();
  });

  it("returns null for missing and corrupt files", async () => {
    const deps = makeDeps(encryptingSafeStorage());
    await expect(loadModelKey(deps)).resolves.toBeNull();

    const fs = await import("node:fs");
    fs.writeFileSync(deps.filePath, "{not json", { mode: 0o600 });
    await expect(loadModelKey(deps)).resolves.toBeNull();

    fs.writeFileSync(deps.filePath, JSON.stringify({ version: 2 }), {
      mode: 0o600,
    });
    await expect(loadModelKey(deps)).resolves.toBeNull();
  });

  it("clears the stored credential", async () => {
    const deps = makeDeps(encryptingSafeStorage());
    await saveModelKey(deps, { provider: "deepseek", apiKey: API_KEY });
    expect(hasStoredCredentialFile(deps)).toBe(true);

    clearModelKey(deps);
    expect(hasStoredCredentialFile(deps)).toBe(false);
    await expect(loadModelKey(deps)).resolves.toBeNull();
    // Clearing twice is fine.
    clearModelKey(deps);
  });

  it("never includes key material in the loggable summary", async () => {
    const deps = makeDeps(encryptingSafeStorage());
    const saved = await saveModelKey(deps, {
      provider: "deepseek",
      apiKey: API_KEY,
    });
    const summary = describeSecretSummary(saved);
    expect(summary).toEqual({
      provider: "deepseek",
      encryption: "os-keychain",
    });
    expect(JSON.stringify(summary)).not.toContain(API_KEY);
  });
});
