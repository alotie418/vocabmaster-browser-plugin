// Edge TTS via service worker, with Web Speech API fallback
let currentAudio = null;

async function speak(word) {
  // Stop any currently playing audio
  if (currentAudio) {
    currentAudio.pause();
    currentAudio = null;
  }
  if (window.speechSynthesis) {
    window.speechSynthesis.cancel();
  }

  try {
    const resp = await chrome.runtime.sendMessage({ type: 'TTS', word });
    if (resp && resp.ok && resp.audio) {
      const url = 'data:audio/mpeg;base64,' + resp.audio;
      currentAudio = new Audio(url);
      currentAudio.play();
      return;
    }
  } catch {
    // Service worker unavailable or TTS failed
  }

  // Fallback to Web Speech API
  if (!window.speechSynthesis) return;
  const utterance = new SpeechSynthesisUtterance(word);
  utterance.lang = 'en-US';
  utterance.rate = 0.9;
  window.speechSynthesis.speak(utterance);
}
