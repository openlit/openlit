/**
 * Vercel's AI SDK, from version 7: turns on its own OpenTelemetry integration.
 *
 * That is a package of its own, which has to fit the app's version of `ai`. So the
 * app installs it, and this finds it when the AI SDK is first used.
 */
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { diag } from '@opentelemetry/api';

const PACKAGE = '@ai-sdk/otel';
type Integration = Record<string | symbol, unknown>;

/** Where the AI SDK looks for integrations. `registerTelemetry()` adds to the same list. */
const registry = globalThis as { AI_SDK_TELEMETRY_INTEGRATIONS?: Integration[] };

export default class AISDKInstrumentation {
  private readonly entry: Integration;
  private loaded?: Integration;

  constructor() {
    this.entry = new Proxy<Integration>(
      {},
      {
        get: (_, name) => {
          const target = (this.loaded ??= this.load());
          const value = target[name];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }
    );
    this.enable();
  }

  enable(): void {
    const integrations = (registry.AI_SDK_TELEMETRY_INTEGRATIONS ??= []);
    if (!integrations.includes(this.entry)) integrations.push(this.entry);
  }

  disable(): void {
    const integrations = registry.AI_SDK_TELEMETRY_INTEGRATIONS ?? [];
    if (integrations.includes(this.entry)) integrations.splice(integrations.indexOf(this.entry), 1);
  }

  // It finds the global providers on its own.
  setTracerProvider(): void {}
  setMeterProvider(): void {}

  private load(): Integration {
    const others = registry.AI_SDK_TELEMETRY_INTEGRATIONS!.filter((one) => one !== this.entry);
    // The app has turned it on itself.
    if (others.some((one) => one?.constructor?.name === 'OpenTelemetry')) return {};
    try {
      const { OpenTelemetry } = requireFromApp(PACKAGE);
      return new OpenTelemetry();
    } catch (error) {
      diag.warn(`openlit: to record the AI SDK, install ${PACKAGE}`);
      diag.debug(`openlit: could not load ${PACKAGE}`, error);
      return {};
    }
  }
}

function requireFromApp(name: string): any {
  const started = process.argv[1];
  try {
    return createRequire(started ? realpathSync(started) : __filename)(name);
  } catch {
    return createRequire(join(process.cwd(), 'app.js'))(name);
  }
}
