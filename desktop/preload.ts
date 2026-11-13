// Preload script. Runs with contextIsolation: true and nodeIntegration: false,
// in a sandboxed renderer, so the only thing the page receives is the frozen
// object exposed below. No IPC is wired yet; later tickets add narrow,
// allow-listed methods here (RFC 0019 D9/D10).
import { contextBridge } from "electron";

const VERSION_ARG = "--nutribuddy-app-version=";

function readAppVersion(): string {
  const arg = process.argv.find((value) => value.startsWith(VERSION_ARG));
  return arg ? arg.slice(VERSION_ARG.length) : "unknown";
}

export interface DesktopBridge {
  /** Application version, injected by the main process at window creation. */
  readonly version: string;
}

const bridge: DesktopBridge = Object.freeze({ version: readAppVersion() });

contextBridge.exposeInMainWorld("__NUTRIBUDDY_DESKTOP__", bridge);
