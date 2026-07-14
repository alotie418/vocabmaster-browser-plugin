// Preset grammar syllabus — the taxonomy every saved grammar point maps onto.
// AI prompts constrain `topic` to these slugs so points cluster consistently
// (and the NOCASE unique index on point names actually catches repeats), and
// the 专题地图 aggregates library mastery by them.
const GRAMMAR_TOPICS = [
  { slug: 'tense',        name: '时态',       subs: ['一般现在时与一般过去时', '现在进行时与过去进行时', '现在完成时', '过去完成时', '将来时态', '过去将来时'] },
  { slug: 'passive',      name: '被动语态',   subs: ['一般时态的被动', '完成时态的被动', '情态动词的被动', '短语动词的被动'] },
  { slug: 'nonfinite',    name: '非谓语动词', subs: ['不定式作主语和宾语', '动名词', '现在分词作状语', '过去分词作定语', '独立主格结构'] },
  { slug: 'relative',     name: '定语从句',   subs: ['关系代词 who/which/that', '关系副词 when/where/why', '非限制性定语从句', '介词+关系代词'] },
  { slug: 'noun-clause',  name: '名词性从句', subs: ['宾语从句', '主语从句', '表语从句', '同位语从句'] },
  { slug: 'adverbial',    name: '状语从句',   subs: ['时间状语从句', '条件状语从句', '让步状语从句', '原因、结果与目的状语从句'] },
  { slug: 'subjunctive',  name: '虚拟语气',   subs: ['if 虚拟条件句', 'wish/would rather 后的虚拟', 'suggest/demand 后的虚拟', 'It is time 句型'] },
  { slug: 'comparison',   name: '比较结构',   subs: ['比较级与最高级', 'as...as 结构', 'the more...the more 句型', '倍数表达'] },
  { slug: 'article-prep', name: '冠词与介词', subs: ['定冠词与不定冠词', '零冠词', '时间与地点介词', '介词固定搭配'] },
  { slug: 'modal',        name: '情态动词',   subs: ['can/could/may/might', 'must 与 have to', 'should/ought to', '情态动词+完成式表推测'] },
  { slug: 'agreement',    name: '主谓一致',   subs: ['就近原则', '集体名词', '不定代词作主语', '倒装句中的主谓一致'] },
  { slug: 'inversion',    name: '倒装与强调', subs: ['否定词开头的倒装', 'only 状语开头的倒装', 'It is...that 强调句', 'so/neither 倒装'] },
  { slug: 'other',        name: '其他',       subs: [] }
];

const TOPIC_SLUGS = GRAMMAR_TOPICS.map(t => t.slug);

function topicName(slug) {
  const t = GRAMMAR_TOPICS.find(t => t.slug === slug);
  return t ? t.name : '其他';
}

export { GRAMMAR_TOPICS, TOPIC_SLUGS, topicName };
