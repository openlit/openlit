// Starts OpenLIT, stops it, and starts it again, as an app that reloads its settings does.
const openlit = require('../../dist/index.js');

async function main() {
  openlit.init({ otlpHeaders: { 'x-key': 'a,b%41' } });
  const OpenAI = require('openai');
  const client = new OpenAI({ apiKey: 'test', baseURL: `${process.env.API}/v1`, maxRetries: 0 });
  const ask = (model) =>
    client.chat.completions.create({ model, messages: [{ role: 'user', content: 'Hi' }] });
  await ask('first');
  await openlit.shutdown();
  await ask('between');
  openlit.init();
  await ask('second');
  await openlit.shutdown();
}
main();
