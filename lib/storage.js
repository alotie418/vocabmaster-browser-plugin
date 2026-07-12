const CONFIG_KEYS = [
  'apiUrl', 'apiToken', 'geminiKey', 'userName',
  'selectionTrigger', 'highlightSaved', 'dailyReviewLimit', 'dailyNewLimit',
  'theme', 'reviewReminder', 'reminderHour'
];
// Keys that must be filled in before the extension can work
const REQUIRED_KEYS = ['apiUrl', 'apiToken', 'geminiKey', 'userName'];
const CONFIG_DEFAULTS = {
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

function isConfigured(config) {
  return REQUIRED_KEYS.every(key => config[key] && config[key].trim() !== '');
}

export { getConfig, saveConfig, isConfigured };
