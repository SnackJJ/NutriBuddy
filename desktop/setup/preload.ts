// Preload for the first-run setup window (RFC 0019 D9).
//
// The setup renderer gets exactly two operations, both one-shot IPC calls, and
// no Node access. `getConfig` never returns the key; `saveConfig` sends the key
// to the main process and receives only storage metadata back.
import { contextBridge, ipcRenderer } from "electron";
import type { SecretStorageStatus, SetupProvider } from "../secrets";

export interface SetupConfigView {
  readonly provider: SetupProvider | null;
  readonly hasApiKey: boolean;
  readonly storage: SecretStorageStatus;
}

export interface SaveSetupInput {
  readonly provider: SetupProvider;
  readonly apiKey: string;
}

export interface SaveSetupView {
  readonly ok: true;
  readonly provider: SetupProvider;
  readonly storage: SecretStorageStatus;
}

const bridge = Object.freeze({
  getConfig: (): Promise<SetupConfigView> =>
    ipcRenderer.invoke("nutribuddy:setup:get-config"),
  saveConfig: (input: SaveSetupInput): Promise<SaveSetupView> =>
    ipcRenderer.invoke("nutribuddy:setup:save-config", input),
});

contextBridge.exposeInMainWorld("__NUTRIBUDDY_SETUP__", bridge);
