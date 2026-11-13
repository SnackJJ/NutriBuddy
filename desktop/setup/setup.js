// First-run setup renderer (RFC 0019 D9).
//
// The API key lives in this DOM input only until the form is submitted; it is
// sent to the main process once through `saveConfig`, then the input is cleared
// and the window is closed by the main process. `getConfig` deliberately returns
// only provider/presence/storage metadata — never the key.
"use strict";

const bridge = window.__NUTRIBUDDY_SETUP__;

const form = document.getElementById("setup-form");
const providerSelect = document.getElementById("provider");
const keyInput = document.getElementById("api-key");
const saveButton = document.getElementById("save");
const statusLine = document.getElementById("status");
const storageNote = document.getElementById("storage-note");

const STORAGE_COPY = {
  "os-keychain": "密钥会用系统密钥库（safeStorage）加密后保存。",
  "weak-ciphertext":
    "密钥会经 safeStorage 加密后保存，但当前系统没有真正的密钥环（Linux basic_text），只有弱保护。",
  "plaintext-0600":
    "当前系统没有可用的 safeStorage 后端：密钥将以权限 0600 的明文文件保存。请确保这台机器的磁盘由你独占。",
};

function setStatus(message, kind) {
  statusLine.textContent = message;
  if (kind) statusLine.dataset.kind = kind;
  else delete statusLine.dataset.kind;
}

function describeStorage(storage) {
  const base = STORAGE_COPY[storage.encryption] ?? "";
  return storage.warning ? `${base}（${storage.warning}）` : base;
}

async function loadConfig() {
  try {
    const config = await bridge.getConfig();
    if (config.provider) providerSelect.value = config.provider;
    storageNote.textContent = describeStorage(config.storage);
    if (config.hasApiKey) {
      setStatus("已保存过一个密钥；重新填写会覆盖它。", "ok");
    }
  } catch (error) {
    setStatus(
      `无法读取当前配置：${error instanceof Error ? error.message : "未知错误"}`,
      "error",
    );
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const provider = providerSelect.value;
  const apiKey = keyInput.value.trim();
  if (apiKey.length === 0) {
    setStatus("请填写 API Key。", "error");
    keyInput.focus();
    return;
  }

  saveButton.disabled = true;
  setStatus("正在保存…");
  try {
    const result = await bridge.saveConfig({ provider, apiKey });
    keyInput.value = "";
    storageNote.textContent = describeStorage(result.storage);
    setStatus("已保存。正在打开 NutriBuddy…", "ok");
    // The main process closes this window once the main window exists.
  } catch (error) {
    setStatus(
      `保存失败：${error instanceof Error ? error.message : "未知错误"}`,
      "error",
    );
    saveButton.disabled = false;
  }
});

keyInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    form.requestSubmit();
  }
});

void loadConfig();
