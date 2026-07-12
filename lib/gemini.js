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
- examples: 包含2个例句的数组，每个元素为 {"en": "英文例句", "zh": "中文翻译"}
- synonyms: 1-3个近义词或易混词（英文字符串数组；没有合适的则为空数组 []）
- root: 词根词缀拆解及含义（中文，例如 "in-(不) + credible(可信的) → 难以置信的"；无明显词根则留空字符串）
- mnemonic: 一句简短的中文助记或联想，帮助记住这个词（没有则留空字符串）`;

  return prompt;
}

function parseGeminiResponse(text) {
  let cleaned = text.trim();
  // Strip markdown code fences if present
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?\s*```$/, '');
  }
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    // If JSON is truncated (incomplete response), provide a clear error
    if (e.message.includes('Unterminated') || e.message.includes('Unexpected end')) {
      throw new Error('AI 返回内容不完整（被截断），请重试');
    }
    throw new Error('AI 返回格式错误，请重试');
  }
}

async function requestGemini(prompt, generationConfig, apiKey) {
  const response = await fetch(`${GEMINI_ENDPOINT}?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        thinkingConfig: { thinkingBudget: 0 },
        ...generationConfig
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
  const candidate = data.candidates?.[0];
  if (candidate?.finishReason === 'MAX_TOKENS') {
    throw new Error('AI 返回内容不完整（被截断），请重试');
  }
  // Gemini 2.5 thinking models put thought in separate parts; extract the text part
  const parts = candidate?.content?.parts || [];
  const textPart = parts.find(p => p.text !== undefined && !p.thought);
  const text = textPart?.text || parts[parts.length - 1]?.text;
  if (!text) {
    throw new Error('Gemini 返回了空结果');
  }

  return parseGeminiResponse(text);
}

async function callGemini(word, context, apiKey) {
  const prompt = buildPrompt(word, context);
  return requestGemini(prompt, { temperature: 0.3, maxOutputTokens: 1024 }, apiKey);
}

async function callGeminiSentence(sentence, apiKey) {
  const prompt = `你是一个英语学习助手，面向中级英语学习者（中文母语）。请翻译以下英文句子，并从中挑选对学习者最有价值的重点词汇或短语（最多3个，太简单的词不要选）。

句子：${sentence}

请返回严格的 JSON 格式（不要包含 markdown 代码块或任何其他文字）：
{
  "translation": "自然流畅的中文翻译",
  "key_terms": [{"term": "重点词汇或短语（原形）", "meaning": "简短中文释义"}]
}`;

  return requestGemini(prompt, { temperature: 0.3, maxOutputTokens: 1024 }, apiKey);
}

// ============================================================
// Grammar Exercise Generation
// ============================================================
const DEFAULT_WORDS = ['make', 'take', 'give', 'come', 'go', 'think', 'know', 'want', 'tell', 'find'];

function buildGrammarPrompt(words, exerciseType) {
  const typeDesc = {
    fill: '填空题（在句子中留出空白 ___，给出4个选项）',
    correct: '改错题（给出含语法错误的句子，用户找出并改正）',
    compose: '造句题（给出中文提示和语法要求，用户用英语造句）',
    mixed: '混合题型（填空题2道 + 改错题2道 + 造句题1道）'
  };

  return `你是一个英语语法教学助手，面向中级英语学习者（中文母语）。请基于以下单词生成语法练习题。

单词列表：${words.join(', ')}
练习类型：${typeDesc[exerciseType] || typeDesc.mixed}

请返回严格的 JSON 格式（不要包含 markdown 代码块或任何其他文字），结构如下：
{
  "grammar_point": "本组题目涉及的语法知识点（中文，如：现在完成时的用法）",
  "grammar_explanation": "语法简要说明（中文，2-3句话，清晰易懂）",
  "exercises": [
    对于填空题(type="fill"):
    {
      "type": "fill",
      "question": "含有 ___ 的英文句子",
      "options": ["选项A", "选项B", "选项C", "选项D"],
      "answer": "正确选项（必须是options中的一个）",
      "explanation": "解析（中文，说明为什么选这个答案）"
    },
    对于改错题(type="correct"):
    {
      "type": "correct",
      "error_sentence": "含有语法错误的英文句子",
      "corrected": "改正后的正确句子",
      "explanation": "解析（中文，说明错误在哪以及为什么要这样改）"
    },
    对于造句题(type="compose"):
    {
      "type": "compose",
      "prompt_cn": "中文造句提示（如：用现在完成时描述你的学习经历）",
      "grammar_hint": "语法提示（如：使用 have/has + 过去分词）",
      "key_word": "必须使用的单词",
      "sample_answer": "参考答案（英文例句）",
      "explanation": "解析（中文）"
    }
  ]
}

要求：
- 生成5道题
- 难度适中，适合中级英语学习者
- 尽量使用给定的单词列表中的词
- 覆盖实用的语法知识点（时态、主谓一致、冠词、介词、从句、被动语态等）
- exercises 数组中每个对象只包含对应 type 需要的字段`;
}

async function callGeminiGrammar(words, exerciseType, apiKey) {
  const wordList = words.length > 0 ? words : DEFAULT_WORDS;
  const prompt = buildGrammarPrompt(wordList, exerciseType);
  return requestGemini(prompt, { temperature: 0.7, maxOutputTokens: 8192 }, apiKey);
}

// ============================================================
// Article word analysis (阅读 tab: pick out words worth learning)
// ============================================================
// Takes candidate words extracted from an article (already deduped and
// stopword-filtered client-side) and asks Gemini to lemmatize, drop the
// too-easy ones, and translate the rest. Returns [{word, translation, pos, freq_rank}].
async function callGeminiArticle(words, excerpt, apiKey) {
  const prompt = `你是一个英语词汇教学助手，面向中级英语学习者（中文母语）。以下是从一篇英文文章中提取的候选词，请从中挑出值得该学习者收录到生词本的词。

候选词：${words.join(', ')}

文章节选（供判断词义语境）：
${excerpt}

要求：
- 还原每个词的原形（如 running → run，studies → study）
- 过滤掉过于简单的词（初中水平以下）、人名地名等专有名词
- 根据文章语境给出最贴切的中文释义
- 结果按对学习者的价值从高到低排序

请返回严格的 JSON 数组（不要包含 markdown 代码块或任何其他文字），每个元素：
{"word": "原形（小写）", "translation": "简洁中文释义", "pos": "词性（如 noun, verb, adjective）", "freq_rank": 常见度1-10}`;

  const data = await requestGemini(prompt, { temperature: 0.3, maxOutputTokens: 4096 }, apiKey);
  return Array.isArray(data) ? data : [];
}

async function callGeminiJudge(userSentence, requirement, apiKey) {
  const prompt = `你是一个英语语法教学助手。请评判以下英语造句是否语法正确并符合要求。

造句要求：${requirement}
用户的句子：${userSentence}

请返回严格的 JSON 格式（不要包含 markdown 代码块或任何其他文字）：
{
  "correct": true或false,
  "score": 1到5的整数（5=完美），
  "feedback": "反馈（中文，1-2句）",
  "suggestion": "如果有错误，给出改进后的句子；如果正确，给出一个类似的好例句"
}`;

  return requestGemini(prompt, { temperature: 0.3, maxOutputTokens: 1024 }, apiKey);
}

export { callGemini, callGeminiSentence, callGeminiGrammar, callGeminiJudge, callGeminiArticle };
