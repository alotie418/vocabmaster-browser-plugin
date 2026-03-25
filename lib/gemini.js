const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

function buildPrompt(word, context) {
  let prompt = `你是一个英语词汇教学助手。请分析以下英语单词或短语的含义。

单词/短语：${word}`;

  if (context) {
    prompt += `\n语境：${context}`;
  }

  prompt += `

请返回严格的 JSON 格式（不要包含 markdown 代码块或任何其他文字），包含以下字段：
- word: 单词或短语原形（小写）
- phonetic: 音标（美式，用 / / 包围；如果是短语则留空字符串）
- pos: 类型（如 noun, verb, adjective, adverb, phrasal verb, idiom, collocation, phrase 等）
- translation: 中文翻译（根据语境选择最准确的释义，简洁明了）
- meaning_en: 英文释义（简洁，一句话）
- freq_rank: 常见度（1=极常见，10=非常罕见）
- examples: 包含2个例句的数组，每个元素为 {"en": "英文例句", "zh": "中文翻译"}`;

  return prompt;
}

function parseGeminiResponse(text) {
  let cleaned = text.trim();
  // Strip markdown code fences if present
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?\s*```$/, '');
  }
  return JSON.parse(cleaned);
}

async function callGemini(word, context, apiKey) {
  const prompt = buildPrompt(word, context);

  const response = await fetch(`${GEMINI_ENDPOINT}?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 1024
      }
    })
  });

  if (!response.ok) {
    if (response.status === 429) {
      throw new Error('请求过于频繁，请稍后再试（Gemini 限制每分钟15次）');
    }
    throw new Error(`Gemini API 错误: ${response.status}`);
  }

  const data = await response.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Gemini 返回了空结果');
  }

  return parseGeminiResponse(text);
}
