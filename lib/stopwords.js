// English function words that should never be treated as "vocabulary":
// excluded from web-page highlighting (GET_VOCAB_SET) and from article
// word extraction (阅读 tab). ES module, shared by the service worker and
// practice.js. Words shorter than 3 letters are filtered by length checks
// before this set is consulted, but short ones are kept here for reuse.
const STOPWORDS = new Set([
  // articles / determiners
  'a', 'an', 'the', 'all', 'any', 'each', 'every', 'no', 'none', 'other',
  'some', 'such', 'that', 'this', 'these', 'those', 'both', 'few', 'many',
  'much', 'more', 'most', 'own', 'same',
  // pronouns
  'i', 'me', 'my', 'mine', 'myself', 'we', 'us', 'our', 'ours', 'ourselves',
  'you', 'your', 'yours', 'yourself', 'he', 'him', 'his', 'himself',
  'she', 'her', 'hers', 'herself', 'it', 'its', 'itself',
  'they', 'them', 'their', 'theirs', 'themselves',
  'who', 'whom', 'whose', 'which', 'what', 'one', 'ones', 'something',
  'anything', 'nothing', 'everything', 'someone', 'anyone', 'everyone',
  // be / auxiliaries / modals
  'am', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'do', 'does', 'did', 'done', 'doing',
  'have', 'has', 'had', 'having',
  'will', 'would', 'can', 'could', 'may', 'might', 'must', 'shall', 'should',
  'not', 'dont', 'cant', 'wont', 'isnt', 'arent', 'didnt', 'doesnt',
  // prepositions / conjunctions
  'about', 'above', 'across', 'after', 'against', 'along', 'among', 'around',
  'as', 'at', 'before', 'behind', 'below', 'beneath', 'beside', 'between',
  'beyond', 'but', 'by', 'down', 'during', 'except', 'for', 'from', 'in',
  'inside', 'into', 'near', 'of', 'off', 'on', 'onto', 'or', 'out', 'outside',
  'over', 'past', 'since', 'than', 'through', 'till', 'to', 'toward',
  'towards', 'under', 'until', 'up', 'upon', 'with', 'within', 'without',
  'and', 'nor', 'so', 'yet', 'if', 'because', 'although', 'though', 'while',
  'when', 'whenever', 'where', 'wherever', 'whether', 'why', 'how', 'unless',
  // common adverbs & fillers
  'again', 'ago', 'almost', 'already', 'also', 'always', 'anywhere', 'away',
  'back', 'even', 'ever', 'far', 'here', 'just', 'never', 'now', 'often',
  'once', 'only', 'quite', 'rather', 'soon', 'still', 'then', 'there',
  'too', 'very', 'well', 'yes', 'please', 'else', 'ok', 'okay',
  // trivially common verbs/nouns not worth flagging on a page
  'get', 'got', 'go', 'goes', 'going', 'went', 'gone', 'make', 'made',
  'say', 'said', 'says', 'see', 'saw', 'seen', 'come', 'came', 'take',
  'took', 'taken', 'put', 'let', 'like', 'want', 'know', 'think', 'thing',
  'things', 'way', 'day', 'time', 'year', 'people', 'good', 'new', 'old'
]);

export { STOPWORDS };
