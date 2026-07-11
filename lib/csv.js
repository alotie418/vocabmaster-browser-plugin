// Column name aliases: maps common Chinese/English column names to standard field names
const COLUMN_ALIASES = {
  'word': 'word', '单词': 'word', '英文': 'word', 'english': 'word', 'vocabulary': 'word', 'vocab': 'word',
  '中文': 'translation', '翻译': 'translation', '释义': 'translation', 'chinese': 'translation',
  'meaning': 'translation', 'definition': 'translation',
  '例句': 'examples_text', 'example': 'examples_text', 'sentence': 'examples_text',
  'examples': 'examples',
  'created_at': 'created_at',
  '音标': 'phonetic', 'phonetic': 'phonetic', 'pronunciation': 'phonetic',
  '词性': 'pos', 'pos': 'pos',
  'translation': 'translation', 'meaning_en': 'meaning_en',
  'freq_rank': 'freq_rank', '词频': 'freq_rank',
  'mastery': 'mastery', '掌握度': 'mastery',
  'context': 'context', '上下文': 'context',
  'tags': 'tags', '标签': 'tags', '分组': 'tags',
};

function parseCSV(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l);
  if (lines.length < 2) return [];

  // Parse header and map to standard field names
  const rawHeaders = parseCSVRow(lines[0]).map(h => h.trim());
  const headers = rawHeaders.map(h => {
    const key = h.toLowerCase();
    return COLUMN_ALIASES[key] || null;
  });

  // For unmapped columns, detect content type from first few data rows
  const unmappedIdxs = [];
  rawHeaders.forEach((h, idx) => {
    if (headers[idx] === null) unmappedIdxs.push(idx);
  });
  if (unmappedIdxs.length > 0) {
    const sampleRows = [];
    for (let i = 1; i < Math.min(lines.length, 6); i++) {
      sampleRows.push(parseCSVRow(lines[i]));
    }
    for (const idx of unmappedIdxs) {
      const samples = sampleRows.map(r => r[idx] || '').filter(s => s.trim());
      if (samples.length === 0) continue;
      const hasMostlyChinese = samples.filter(s => /[\u4e00-\u9fff]/.test(s)).length > samples.length / 2;
      const hasLongEnglish = samples.filter(s => /^[a-zA-Z]/.test(s) && s.split(/\s+/).length > 3).length > samples.length / 2;
      if (hasMostlyChinese && !headers.includes('translation')) {
        headers[idx] = 'translation';
      } else if (hasLongEnglish && !headers.includes('examples_text')) {
        headers[idx] = 'examples_text';
      }
    }
  }

  // Must have a "word" column
  if (!headers.includes('word')) return [];

  const words = [];
  for (let i = 1; i < lines.length; i++) {
    const values = parseCSVRow(lines[i]);
    const obj = {};
    headers.forEach((field, idx) => {
      if (field && values[idx] !== undefined && values[idx].trim()) {
        obj[field] = values[idx].trim();
      }
    });
    // Convert examples_text (plain string) to structured format [{en, zh}]
    if (obj.examples_text) {
      obj.examples = [{ en: obj.examples_text, zh: '' }];
      delete obj.examples_text;
    }
    // An "examples" column holds either JSON (from our own export) or plain text
    if (typeof obj.examples === 'string') {
      try {
        obj.examples = JSON.parse(obj.examples);
      } catch {
        obj.examples = [{ en: obj.examples, zh: '' }];
      }
    }
    if (obj.word) {
      words.push(obj);
    }
  }
  return words;
}

function parseCSVRow(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        result.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
  }
  result.push(current);
  return result;
}
