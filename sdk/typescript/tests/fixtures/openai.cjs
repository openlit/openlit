require('../../dist/index.js').init();
const OpenAI = require('openai');
require('./openai-calls.cjs')(OpenAI);
