/**
 * Configuração de Web Push (VAPID). As três variáveis são opcionais: sem
 * elas o recurso fica desligado — a API não envia nada, não aceita inscrições
 * e informa `pushAvailable: false`. A chave pública também precisa chegar ao
 * frontend (`PUBLIC_WEB_PUSH_PUBLIC_KEY`).
 */
export type WebPushConfig = {
  publicKey: string;
  privateKey: string;
  /** `mailto:` ou URL https de contato, exigido pelos serviços de push. */
  subject: string;
};

export function readWebPushConfig(
  env: NodeJS.ProcessEnv = process.env,
): WebPushConfig | null {
  const publicKey = env.WEB_PUSH_VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim();
  const subject = env.WEB_PUSH_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;
  if (!/^(mailto:|https:\/\/)/.test(subject)) return null;
  return { publicKey, privateKey, subject };
}

export function isWebPushConfigured(env: NodeJS.ProcessEnv = process.env) {
  return readWebPushConfig(env) !== null;
}
