// @ts-expect-error plain ESM fixture module
import { startStorefront } from '../../fixtures/storefront/server.mjs';
// @ts-expect-error plain ESM fixture module
import { startFigmaStub, FIXTURE_FIGMA_TOKEN, FIXTURE_FILE_KEY } from '../../fixtures/figma/server.mjs';
// @ts-expect-error plain ESM fixture module
import { startAnthropicStub, FIXTURE_ANTHROPIC_KEY } from '../../fixtures/anthropic/server.mjs';

export interface Started { url: string; close: () => Promise<void>; state?: any; fileUrl?: string }
export const startShop = startStorefront as (o?: { port?: number }) => Promise<Started>;
export const startFigma = startFigmaStub as () => Promise<Started & { fileUrl: string }>;
export const startClaude = startAnthropicStub as () => Promise<Started>;
export { FIXTURE_FIGMA_TOKEN, FIXTURE_FILE_KEY, FIXTURE_ANTHROPIC_KEY };

export async function control(base: string, body: object) {
  await fetch(base + '/__control', { method: 'POST', body: JSON.stringify(body) });
}
