import { similarity } from './pronunciation.js';

function sentenceHint(sentence, level = 1) {
  return String(sentence || '').trim().split(/\s+/).map(token => {
    const match = token.match(/^([^A-Za-z0-9']*)([A-Za-z0-9']+)([^A-Za-z0-9']*)$/);
    if (!match) return token;
    const [, prefix, word, suffix] = match;
    const chars = [...word];
    if (chars.length <= 1) return `${prefix}${word}${suffix}`;
    const shown = level > 1 && chars.length > 3
      ? `${chars[0]}${'_'.repeat(chars.length - 2)}${chars[chars.length - 1]}`
      : `${chars[0]}${'_'.repeat(Math.max(1, chars.length - 1))}`;
    return `${prefix}${shown}${suffix}`;
  }).join(' ');
}

function evaluateSentenceAnswer(input, target, threshold = 0.85) {
  const ratio = similarity(input, target);
  return {
    pass: !!String(input || '').trim() && ratio >= threshold,
    ratio
  };
}

export { sentenceHint, evaluateSentenceAnswer };
