import { ApplicationError } from '../../../platform/errors.js';
import { OutboundError } from './outbound.js';
export function externalFailure(error: unknown): never {
  if (!(error instanceof OutboundError)) throw error;
  const codes = {
    invalid_endpoint: [400, 'MODEL_ENDPOINT_INVALID'],
    blocked_address: [403, 'MODEL_ENDPOINT_BLOCKED'],
    timeout: [504, 'MODEL_PROVIDER_TIMEOUT'],
    connection: [502, 'MODEL_PROVIDER_CONNECTION'],
    authentication: [502, 'MODEL_PROVIDER_AUTHENTICATION'],
    unsupported: [502, 'MODEL_PROVIDER_UNSUPPORTED'],
    incompatible: [502, 'MODEL_PROVIDER_INCOMPATIBLE'],
  } as const;
  const [status, code] = codes[error.category];
  const message =
    error.category === 'blocked_address'
      ? '目标地址被出站安全策略拦截（若本机开启了代理 Fake-IP 198.18.0.0/15 或私网中转，请在服务端配置 MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS / MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS 放行该 origin）'
      : 'model provider request failed';
  throw new ApplicationError(status, code, message);
}
