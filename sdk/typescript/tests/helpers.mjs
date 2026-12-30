/** What the tests share: a provider that keeps spans, and a server that plays the API. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
/** Loads as the package itself does, so tests and code share one OpenTelemetry. */
export const requireFromPackage = createRequire(new URL('package.json', root));
export const internal = (name) => requireFromPackage(`./dist/${name}.js`);
export const shared = (name) =>
  JSON.parse(readFileSync(new URL(`../shared/${name}`, root), 'utf8'));

/** Answer requests with `respond(path, body)`: an object, or a list to stream. */
export async function startServer(respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const json = request.headers['content-type']?.includes('json');
    const body = json && text ? JSON.parse(text) : undefined;
    requests.push({ path: request.url, headers: request.headers, body });
    const answer = respond(request.url, body);
    if (typeof answer?.status === 'number') {
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.body));
    } else if (answer?.open) {
      // The rest is still to come.
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of answer.open) response.write(`data: ${JSON.stringify(event)}\n\n`);
    } else if (answer?.lines) {
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });
      response.end(answer.lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
    } else if (Buffer.isBuffer(answer)) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(answer);
    } else if (Array.isArray(answer?.events ?? answer)) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of answer.events ?? answer) {
        const name = event.type ? `event: ${event.type}\n` : '';
        response.write(`${name}data: ${JSON.stringify(event)}\n\n`);
      }
      response.end(answer.events ? '' : 'data: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Run a fixture in a process of its own and give back what it printed as JSON. */
export async function run(fixture, { args = [], env = {}, nodeArgs = [] } = {}) {
  const path = fileURLToPath(new URL(`fixtures/${fixture}`, import.meta.url));
  const child = spawn(process.execPath, [...nodeArgs, path, ...args], {
    cwd: fileURLToPath(new URL('.', import.meta.url)),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    timeout: 15_000,
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', (data) => (output += data));
  child.stderr.on('data', (data) => (errors += data));
  const [code] = await once(child, 'close');
  return { code, output, errors };
}

const unwrap = (value) => {
  if (value.arrayValue) return (value.arrayValue.values ?? []).map(unwrap);
  const [kind, raw] = Object.entries(value)[0] ?? [];
  return kind === 'intValue' ? Number(raw) : raw;
};
const attributesOf = (list = []) =>
  Object.fromEntries(list.map(({ key, value }) => [key, unwrap(value)]));

/** The spans an app exported to the server as OTLP JSON, in the order they started. */
export function exportedSpans(requests) {
  return requests
    .filter(({ path }) => path === '/v1/traces')
    .flatMap(({ body }) => body.resourceSpans)
    .flatMap(({ resource, scopeSpans }) =>
      scopeSpans.flatMap(({ scope, spans }) =>
        spans.map((span) => ({
          ...span,
          scope: scope.name,
          attributes: attributesOf(span.attributes),
          resource: attributesOf(resource.attributes),
        }))
      )
    )
    .sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)));
}

/** The names and data points of the metrics an app exported. */
export function exportedMetrics(requests) {
  const metrics = {};
  for (const { body } of requests.filter(({ path }) => path === '/v1/metrics')) {
    for (const { scopeMetrics } of body.resourceMetrics) {
      for (const metric of scopeMetrics.flatMap((scope) => scope.metrics)) {
        const { dataPoints } = metric.histogram ?? metric.gauge ?? metric.sum;
        metrics[metric.name] = dataPoints.map((point) => ({
          ...point,
          attributes: attributesOf(point.attributes),
        }));
      }
    }
  }
  return metrics;
}

/** Settings that send an app's telemetry to the server as JSON. */
export const exportTo = (server) => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: server.url,
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
  OPENLIT_PRICING_JSON: fileURLToPath(new URL('../../../assets/pricing.json', import.meta.url)),
});
