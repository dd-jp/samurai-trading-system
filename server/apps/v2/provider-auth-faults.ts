import type { Logger } from '../../shared/index.js';
import type { SplitSourceName } from './data/index.js';

const AUTH_FAILURES: ReadonlySet<string> = new Set(['http_401', 'http_403']);

const PROVIDER_NAMES: Readonly<Record<SplitSourceName, string>> = {
  eodhd: 'EODHD',
  alpaca: 'Alpaca',
};

export interface ProviderAuthFaults {
  failed(provider: SplitSourceName, reason: string, tradingDate: string): void;
}

export function providerAuthFaults(logger: Logger): ProviderAuthFaults {
  const raised = new Set<string>();
  return {
    failed(provider, reason, tradingDate) {
      const key = `${provider}:${tradingDate}`;
      if (!AUTH_FAILURES.has(reason) || raised.has(key)) return;
      raised.add(key);
      const name = PROVIDER_NAMES[provider];
      logger.log({
        trace_id: 'v2-provider-auth',
        stage: 'v2',
        level: 'error',
        event: 'v2_provider_auth_failed',
        message:
          `${name} refused a read on ${tradingDate} with ${reason}: a key or plan fault, ` +
          `not split or dividend uncertainty; renew the ${name} plan or replace its API key`,
      });
    },
  };
}
