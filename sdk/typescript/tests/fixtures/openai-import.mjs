// Started with --import openlit/register, or not: then only the hook from init() helps.
import openlit from '../../dist/index.js';
if (process.env.CALL_INIT) openlit.init();
const { default: OpenAI } = await import('openai');
const { default: calls } = await import('./openai-calls.cjs');
await calls(OpenAI);
