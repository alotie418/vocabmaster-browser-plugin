const CONFIG_KEYS = ['supaUrl', 'supaKey', 'geminiKey', 'userName'];

async function getConfig() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(CONFIG_KEYS, (result) => {
      resolve({
        supaUrl: result.supaUrl || '',
        supaKey: result.supaKey || '',
        geminiKey: result.geminiKey || '',
        userName: result.userName || ''
      });
    });
  });
}

async function saveConfig(obj) {
  const filtered = {};
  for (const key of CONFIG_KEYS) {
    if (key in obj) filtered[key] = obj[key];
  }
  return new Promise((resolve) => {
    chrome.storage.sync.set(filtered, resolve);
  });
}

function isConfigured(config) {
  return CONFIG_KEYS.every(key => config[key] && config[key].trim() !== '');
}

if (typeof globalThis !== 'undefined' && globalThis.constructor?.name === 'ServiceWorkerGlobalScope') {
  // ES module export for service worker
}
