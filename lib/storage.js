const CONFIG_KEYS = [
  'apiUrl', 'apiToken', 'geminiKey', 'userName',
  // AI provider: 'gemini' (native protocol, uses geminiKey) or an
  // OpenAI-compatible endpoint (deepseek/moonshot/qwen/glm/doubao/minimax/custom → aiBaseUrl+aiModel+aiApiKey)
  'aiProvider', 'aiBaseUrl', 'aiModel', 'aiApiKey',
  'selectionTrigger', 'highlightSaved', 'dailyReviewLimit', 'dailyNewLimit',
  'theme', 'reviewReminder', 'reminderHour'
];
// Keys that must be filled in before the extension can work (plus a usable AI
// config — see hasAIConfig)
const REQUIRED_KEYS = ['apiUrl', 'apiToken', 'userName'];
const CONFIG_DEFAULTS = {
  aiProvider: 'gemini',
  selectionTrigger: 'auto',
  highlightSaved: 'off',   // 'on' → highlight saved words on web pages
  dailyReviewLimit: '60',  // max due cards per review session ('0' = unlimited)
  dailyNewLimit: '20',     // max new (never-reviewed) words introduced per day ('0' = unlimited)
  theme: 'system',         // 'system' | 'light' | 'dark'
  reviewReminder: 'off',   // 'on' → daily OS notification when words are due
  reminderHour: '20'       // hour of day (0-23) to fire the reminder
};

async function getConfig() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(CONFIG_KEYS, (result) => {
      const config = {};
      for (const key of CONFIG_KEYS) {
        config[key] = result[key] || CONFIG_DEFAULTS[key] || '';
      }
      resolve(config);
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

// A usable AI configuration: Gemini needs its key; an OpenAI-compatible
// provider needs endpoint + model (the key is optional — local Ollama has none).
function hasAIConfig(config) {
  if ((config.aiProvider || 'gemini') === 'gemini') {
    return !!(config.geminiKey && config.geminiKey.trim());
  }
  return !!(config.aiBaseUrl && config.aiBaseUrl.trim()
    && config.aiModel && config.aiModel.trim());
}

function isConfigured(config) {
  return REQUIRED_KEYS.every(key => config[key] && config[key].trim() !== '')
    && hasAIConfig(config);
}

export { getConfig, saveConfig, isConfigured, hasAIConfig };
