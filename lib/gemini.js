// AI provider layer: Gemini native protocol + any OpenAI-compatible endpoint
// (/chat/completions). Every call* function takes the full config object and
// routes through requestAI; which backend answers is invisible to callers.

import { GRAMMAR_TOPICS, TOPIC_SLUGS } from './grammar-topics.js';

const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

function geminiEndpoint(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

// Presets fill the settings form (model — and base where applicable — stay
// editable). Every non-gemini entry — and OpenAI, Claude (OpenAI-compat
// layer), OpenRouter, local Ollama via 'custom' — speaks the same
// /chat/completions protocol.
const AI_PRESETS = {
  gemini: { base: '', model: DEFAULT_GEMINI_MODEL },
  deepseek: { base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  moonshot: { base: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  qwen: { base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  // 智谱 GLM: base is /api/paas/v4 (NOT /v1); glm-4.7-flash is the free model.
  glm: { base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.7-flash' },
  // 豆包/火山方舟: the model field takes a Model ID directly (no self-created
  // ep- endpoint id needed), but the model must first be 开通 in the Ark console.
  // doubao-1-5-pro-32k avoids the seed-1.6 series' adaptive-thinking token
  // overhead, which can truncate answers under our small max_tokens (e.g. 1024).
  doubao: { base: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-1-5-pro-32k-250115' },
  // MiniMax: api.minimaxi.com = 国内 key, api.minimax.io = 国际 key (keys are
  // region-bound; if auth fails on one host, switch aiBaseUrl to the other).
  minimax: { base: 'https://api.minimaxi.com/v1', model: 'MiniMax-Text-01' },
  custom: { base: '', model: '' }
};

// Pause between consecutive AI calls (batch import / enrich / article analysis):
// Gemini free tier allows 15 req/min; other providers are typically looser.
function aiDelayMs(config) {
  return (config.aiProvider || 'gemini') === 'gemini' ? 4000 : 1500;
}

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

async function requestGemini(prompt, generationConfig, config) {
  const model = (config.aiModel || '').trim() || DEFAULT_GEMINI_MODEL;
  const response = await fetch(`${geminiEndpoint(model)}?key=${config.geminiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        // flash models: turn thinking off for speed; pro models can't disable
        // it, so let them think (the parser already skips thought parts)
        ...(model.includes('flash') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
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

// OpenAI-compatible chat/completions call, same strict-JSON contract
async function requestOpenAI(prompt, generationConfig, config) {
  const base = (config.aiBaseUrl || '').replace(/\/+$/, '');
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // local endpoints (Ollama) run without a key
      ...(config.aiApiKey ? { 'Authorization': `Bearer ${config.aiApiKey}` } : {})
    },
    body: JSON.stringify({
      model: config.aiModel,
      messages: [{ role: 'user', content: prompt }],
      temperature: generationConfig.temperature,
      max_tokens: generationConfig.maxOutputTokens
    })
  });

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('模型 API Key 无效或无权限');
    }
    if (response.status === 429) {
      throw new Error('模型请求过于频繁，请稍后再试');
    }
    if (response.status === 404) {
      throw new Error('接口地址或模型名称不存在，请检查设置');
    }
    throw new Error(`模型 API 错误: ${response.status}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0];
  if (choice?.finish_reason === 'length') {
    throw new Error('AI 返回内容不完整（被截断），请重试');
  }
  let text = choice?.message?.content;
  if (!text) {
    throw new Error('模型返回了空结果');
  }
  // reasoning models (DeepSeek-R1 / Qwen3 style) may prepend a <think> block
  text = text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, '');
  return parseGeminiResponse(text);
}

// Route to the configured provider
async function requestAI(prompt, generationConfig, config) {
  if ((config.aiProvider || 'gemini') === 'gemini') {
    return requestGemini(prompt, generationConfig, config);
  }
  return requestOpenAI(prompt, generationConfig, config);
}

async function callGemini(word, context, config) {
  const prompt = buildPrompt(word, context);
  return requestAI(prompt, { temperature: 0.3, maxOutputTokens: 1024 }, config);
}

async function callGeminiSentence(sentence, config) {
  const prompt = `你是一个英语学习助手，面向中级英语学习者（中文母语）。请翻译以下英文句子，并从中挑选对学习者最有价值的重点词汇或短语（最多3个，太简单的词不要选）。

句子：${sentence}

请返回严格的 JSON 格式（不要包含 markdown 代码块或任何其他文字）：
{
  "translation": "自然流畅的中文翻译",
  "key_terms": [{"term": "重点词汇或短语（原形）", "meaning": "简短中文释义"}]
}`;

  return requestAI(prompt, { temperature: 0.3, maxOutputTokens: 1024 }, config);
}

// ============================================================
// Grammar Exercise Generation
// ============================================================
const DEFAULT_WORDS = ['make', 'take', 'give', 'come', 'go', 'think', 'know', 'want', 'tell', 'find'];

// Shared prompt fragments: constrain topic to the preset syllabus and push
// point names toward standard short terms, so the grammar library's NOCASE
// unique index actually dedups repeat concepts across sessions.
const TOPIC_RULE = `topic 必须是以下 slug 之一：${TOPIC_SLUGS.join(', ')}`
  + `（${GRAMMAR_TOPICS.map(t => `${t.slug}=${t.name}`).join('，')}），不确定时用 other`;
const POINT_NAMING_RULE = '语法点名称用简短的标准术语（如：现在完成时、宾语从句、if 虚拟条件句），不要写成解释性长句';

// Coerce an AI-returned topic to a valid syllabus slug: accept a slug as-is,
// map a Chinese topic NAME (a common LLM deviation from the "use the slug"
// instruction) back to its slug, else fall back to 'other'. Without this a
// non-slug value is stored raw and the 专题地图 silently mis-buckets it.
function coerceTopic(t) {
  const s = String(t || '').trim();
  if (TOPIC_SLUGS.includes(s)) return s;
  const byName = GRAMMAR_TOPICS.find(x => x.name === s);
  return byName ? byName.slug : 'other';
}

// The three exercise shapes, shared by every prompt that generates exercises
// so the card renderer never has to care where a question came from.
const EXERCISE_TYPE_SPEC = `对于填空题(type="fill"):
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
    }`;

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
  "grammar_point": "本组题目涉及的语法知识点（中文，如：现在完成时）",
  "topic": "该语法点所属专题的 slug",
  "grammar_explanation": "语法简要说明（中文，2-3句话，清晰易懂）",
  "exercises": [
    ${EXERCISE_TYPE_SPEC}
  ]
}

要求：
- 生成5道题
- 难度适中，适合中级英语学习者
- 尽量使用给定的单词列表中的词
- 覆盖实用的语法知识点（时态、主谓一致、冠词、介词、从句、被动语态等）
- ${POINT_NAMING_RULE}
- ${TOPIC_RULE}
- exercises 数组中每个对象只包含对应 type 需要的字段`;
}

async function callGeminiGrammar(words, exerciseType, config) {
  const wordList = words.length > 0 ? words : DEFAULT_WORDS;
  const prompt = buildGrammarPrompt(wordList, exerciseType);
  const data = await requestAI(prompt, { temperature: 0.7, maxOutputTokens: 8192 }, config);
  const obj = data && typeof data === 'object' ? data : {};
  // Normalize so downstream `.map`/pool code never sees a non-array exercises
  // field and the topic is always a valid slug.
  return { ...obj, topic: coerceTopic(obj.topic), exercises: Array.isArray(obj.exercises) ? obj.exercises : [] };
}

// Fresh exercises targeting ONE saved grammar point — ammunition for the
// review queue. Same per-type shapes as buildGrammarPrompt, so the shared
// card renderer works unchanged.
async function callGrammarPointExercises(point, config) {
  const examples = (Array.isArray(point.examples) ? point.examples : [])
    .map(e => e && e.en).filter(Boolean).slice(0, 2);
  const prompt = `你是一个英语语法教学助手，面向中级英语学习者（中文母语）。请针对语法点「${point.point}」出 4 道练习题：2 道填空题 + 1 道改错题 + 1 道造句题。
${point.explanation ? `\n语法点讲解：${point.explanation}` : ''}${examples.length ? `\n参考例句：${examples.join(' / ')}` : ''}

请返回严格的 JSON 格式（不要包含 markdown 代码块或任何其他文字），结构如下：
{
  "exercises": [
    ${EXERCISE_TYPE_SPEC}
  ]
}

要求：
- 每道题都必须考查「${point.point}」这个语法点
- 难度适中，适合中级英语学习者
- exercises 数组中每个对象只包含对应 type 需要的字段`;

  const data = await requestAI(prompt, { temperature: 0.7, maxOutputTokens: 4096 }, config);
  return Array.isArray(data?.exercises) ? data.exercises : [];
}

// One-call lesson for a syllabus point (专题地图「学习」): explanation +
// bilingual examples + a starter exercise pool, so the point enters the
// library fully formed instead of waiting for the backfill queue.
async function callGrammarLesson(pointName, topicSlug, config) {
  const topic = GRAMMAR_TOPICS.find(t => t.slug === topicSlug);
  const prompt = `你是一个英语语法教学助手，面向中级英语学习者（中文母语）。请为语法点「${pointName}」${topic ? `（所属专题：${topic.name}）` : ''}生成一份学习卡片。

请返回严格的 JSON 格式（不要包含 markdown 代码块或任何其他文字），结构如下：
{
  "point": "${pointName}",
  "topic": "${topicSlug || 'other'}",
  "explanation": "语法讲解（中文，3-4句，清晰易懂，覆盖核心规则和易错点）",
  "examples": [ {"en": "英文例句", "zh": "中文翻译"}, {"en": "英文例句", "zh": "中文翻译"} ],
  "exercises": [
    ${EXERCISE_TYPE_SPEC}
  ]
}

要求：
- exercises 共 4 道：2 道填空题 + 1 道改错题 + 1 道造句题，全部考查「${pointName}」
- 难度适中，适合中级英语学习者
- exercises 数组中每个对象只包含对应 type 需要的字段`;

  const data = await requestAI(prompt, { temperature: 0.7, maxOutputTokens: 8192 }, config);
  const obj = data && typeof data === 'object' ? data : {};
  // Normalize like the sibling generators: guarantee arrays and a valid slug so
  // an off-shape AI reply degrades to an empty pool instead of crashing the
  // 学习 preview / capExercisePool.
  return {
    ...obj,
    point: obj.point || pointName,
    topic: coerceTopic(obj.topic || topicSlug),
    examples: Array.isArray(obj.examples) ? obj.examples : [],
    exercises: Array.isArray(obj.exercises) ? obj.exercises : []
  };
}

// ============================================================
// Article close-reading (阅读 tab): vocab+phrases, translation, grammar
// ============================================================
// Read a passage directly (no client-side pre-tokenizing) and pull out words
// AND multi-word phrases worth learning — the model sees the whole text so it
// can catch phrasal verbs / idioms / collocations a word regex never could.
// Returns [{term, kind:'word'|'phrase', translation, pos, freq_rank}].
async function callArticleVocab(passage, config) {
  const prompt = `你是一个英语词汇教学助手，面向中级英语学习者（中文母语）。阅读下面这段英文，挑出值得该学习者收录到生词本的**生词和短语**。

英文：
${passage}

要求：
- 既要单词，也要短语/固定搭配（如 phrasal verb、idiom、collocation，例如 "look forward to"、"in terms of"）
- 单词还原为原形（running → run，studies → study）；短语保留习惯形式（用原形动词，如 "look forward to"）
- 过滤掉过于简单的词（初中水平以下）、人名地名等专有名词
- 根据文章语境给出最贴切的中文释义
- 最多 25 个，按对学习者的价值从高到低排序

请返回严格的 JSON 数组（不要包含 markdown 代码块或任何其他文字），每个元素：
{"term": "单词原形或短语（小写）", "kind": "word 或 phrase", "translation": "简洁中文释义", "pos": "词性（如 noun, verb, adjective, phrasal verb, idiom, collocation）", "freq_rank": 常见度1-10}`;

  const data = await requestAI(prompt, { temperature: 0.3, maxOutputTokens: 4096 }, config);
  return Array.isArray(data) ? data : [];
}

// Sentence-by-sentence translation for the close-reading view.
// Returns [{en, zh}] aligned to the source sentences.
async function callArticleTranslation(passage, config) {
  const prompt = `你是一个英语翻译助手，面向中级英语学习者（中文母语）。请把下面这段英文逐句翻译成自然流畅的中文。

英文：
${passage}

要求：
- 按原文断句，一句英文对应一句中文
- 翻译要自然通顺，不要生硬直译
- 保持原文顺序

请返回严格的 JSON 数组（不要包含 markdown 代码块或任何其他文字），每个元素：
{"en": "英文原句", "zh": "中文翻译"}`;

  const data = await requestAI(prompt, { temperature: 0.3, maxOutputTokens: 8192 }, config);
  return Array.isArray(data) ? data : [];
}

// Pick out the key grammar points actually used in the passage and explain
// them, each anchored to a real sentence from the text.
// Returns [{point, explanation, example}].
async function callArticleGrammar(passage, config) {
  const prompt = `你是一个英语语法教学助手，面向中级英语学习者（中文母语）。请找出下面这段英文里出现的 2-4 个重点语法点并讲解。

英文：
${passage}

要求：
- 只讲文中真实出现的语法点（如时态、从句、被动语态、非谓语动词、虚拟语气、比较结构等）
- 每个语法点用文中的一个原句作为例子
- 讲解简明易懂，2-3 句话，中文
- ${POINT_NAMING_RULE}
- ${TOPIC_RULE}

请返回严格的 JSON 数组（不要包含 markdown 代码块或任何其他文字），每个元素：
{"point": "语法点名称（中文，如 现在完成时）", "topic": "该语法点所属专题的 slug", "explanation": "讲解（中文，2-3句）", "example": "文中的英文原句"}`;

  const data = await requestAI(prompt, { temperature: 0.4, maxOutputTokens: 4096 }, config);
  // Coerce each point's topic to a valid slug (the AI often returns the Chinese
  // name shown in TOPIC_RULE instead of the slug).
  return Array.isArray(data) ? data.map(p => ({ ...p, topic: coerceTopic(p && p.topic) })) : [];
}

async function callGeminiJudge(userSentence, requirement, config) {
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

  return requestAI(prompt, { temperature: 0.3, maxOutputTokens: 1024 }, config);
}

export {
  callGemini, callGeminiSentence, callGeminiGrammar, callGeminiJudge,
  callArticleVocab, callArticleTranslation, callArticleGrammar,
  callGrammarPointExercises, callGrammarLesson,
  AI_PRESETS, aiDelayMs
};
