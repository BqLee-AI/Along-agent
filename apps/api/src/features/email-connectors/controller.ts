import { Elysia } from 'elysia';
import { z } from 'zod';
import {
  configuredAppOrigin,
  matchesConfiguredOrigin,
  ownerSessionOf,
  requireSignedSession,
  type HttpAccess,
} from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { forbidden, notFound, notReady, validationError } from '../../platform/errors.js';
import type { EmailConnectorService } from './service.js';

export const emailConnectorWriteScope = '/api/v1/connectors/email';
const base = emailConnectorWriteScope;

const uuid = z.string().uuid();
const tlsMode = z.enum(['imaps', 'starttls']);
const passwordSchema = z
  .string()
  .min(1, '请输入授权码或应用专用密码。')
  .max(1024)
  .refine((v) => !/[\r\n\0]/.test(v), '授权码包含非法控制字符。');
const emailAddressSchema = z
  .string()
  .trim()
  .min(3, '请输入有效的邮箱地址。')
  .max(320)
  .refine((v) => !/[\s\r\n\0]/.test(v) && v.includes('@'), '请输入有效的邮箱地址。');
const imapHostSchema = z.string().trim().min(1, '请输入 IMAP 主机地址。').max(255);
const imapPortSchema = z.number().int().min(1).max(65535);
// Preserve exact IMAP mailbox names (do NOT .trim() mailbox identity!).
const folderItemSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(255)
    .refine((v) => !/[\r\n\0]/.test(v) && v.trim().length > 0, '包含无效的文件夹名称。'),
  displayName: z.string().trim().min(1).max(255).optional(),
});
const lookbackDaysSchema = z.number().int().min(1).max(30);
const maxMessagesSchema = z.number().int().min(1).max(20);

const probeSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('credentials'),
    emailAddress: emailAddressSchema,
    imapHost: imapHostSchema,
    imapPort: imapPortSchema,
    tlsMode,
    password: passwordSchema,
  }),
  z.strictObject({
    mode: z.literal('saved'),
    connectionId: uuid,
    revision: uuid,
  }),
]);

const createSchema = z.strictObject({
  label: z.string().trim().max(120).optional(),
  emailAddress: emailAddressSchema,
  imapHost: imapHostSchema,
  imapPort: imapPortSchema,
  tlsMode,
  password: passwordSchema,
  folders: z.array(folderItemSchema).min(1, '请至少选择一个允许读取的文件夹。').max(20),
  lookbackDays: lookbackDaysSchema.default(7),
  maxMessagesPerRead: maxMessagesSchema.default(20),
});

const credentialUpdateSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('keep') }),
  z.strictObject({ action: z.literal('replace'), password: passwordSchema }),
]);

const updateSchema = z.strictObject({
  revision: uuid,
  label: z.string().trim().max(120).optional(),
  emailAddress: emailAddressSchema.optional(),
  imapHost: imapHostSchema.optional(),
  imapPort: imapPortSchema.optional(),
  tlsMode: tlsMode.optional(),
  credential: credentialUpdateSchema.default({ action: 'keep' }),
  folders: z.array(folderItemSchema).min(1).max(20).optional(),
  lookbackDays: lookbackDaysSchema.optional(),
  maxMessagesPerRead: maxMessagesSchema.optional(),
});

const disconnectSchema = z.strictObject({
  revision: uuid,
});

const smtpTlsMode = z.enum(['smtps', 'starttls']);
const smtpHostSchema = z.string().trim().min(1, '请输入 SMTP 主机地址。').max(255);
const smtpPortSchema = z.number().int().min(1).max(65535);
const smtpProbeSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('credentials'),
    senderAddress: emailAddressSchema,
    smtpHost: smtpHostSchema,
    smtpPort: smtpPortSchema,
    tlsMode: smtpTlsMode,
    password: passwordSchema,
  }),
  z.strictObject({
    mode: z.literal('saved'),
    revision: uuid,
  }),
]);
const smtpUpsertSchema = z.strictObject({
  revision: uuid.optional(),
  senderAddress: emailAddressSchema,
  smtpHost: smtpHostSchema,
  smtpPort: smtpPortSchema,
  tlsMode: smtpTlsMode,
  credential: credentialUpdateSchema,
});
const smtpRevokeSchema = z.strictObject({
  revision: uuid,
});

function routeId(raw: string): string {
  const parsed = uuid.safeParse(raw);
  if (!parsed.success) throw notFound('找不到该邮箱连接。');
  return parsed.data;
}

export function createEmailConnectorController(
  service: EmailConnectorService | undefined,
  access: HttpAccess,
) {
  const expectedOrigin = configuredAppOrigin();
  const parseCredential = access.parser({ model: true });
  const parseWrite = access.parser();

  const loginRequired = () => forbidden('请先登录 Along。');
  async function signed(request: Request) {
    const actor = requireSignedSession(await access.requireActor(request), loginRequired);
    if (!service) throw notReady('个人邮箱连接器暂不可用。');
    return { service, actor: ownerSessionOf(actor) };
  }

  async function parseBody<T>(
    request: Request,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    credential = false,
  ) {
    const context = await signed(request);
    if (!matchesConfiguredOrigin(request, expectedOrigin)) throw forbidden('Origin mismatch');
    const raw = await (credential ? parseCredential : parseWrite)({ request });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw validationError(parsed.error.issues[0]?.message ?? '请检查邮箱连接配置。');
    }
    return { ...context, input: parsed.data };
  }

  return new Elysia({ name: 'email-connectors', strictPath: true })
    .get(base, async ({ request, set }) => {
      set.headers['cache-control'] = 'no-store';
      const { service, actor } = await signed(request);
      return okEnvelope(await service.list(actor), access.requestId(request));
    })
    .post(
      `${base}/probe`,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service, actor, input } = await parseBody(request, probeSchema, true);
        return okEnvelope(await service.probe(actor, input), access.requestId(request));
      },
      { parse: 'none' },
    )
    .post(
      base,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service, actor, input } = await parseBody(request, createSchema, true);
        return okEnvelope(await service.create(actor, input), access.requestId(request));
      },
      { parse: 'none' },
    )
    .post(
      `${base}/:id/update`,
      async ({ request, params, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service, actor, input } = await parseBody(request, updateSchema, true);
        return okEnvelope(
          await service.update(actor, routeId(params.id), input),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .post(
      `${base}/:id/disable-read`,
      async ({ request, params, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service, actor, input } = await parseBody(request, disconnectSchema, false);
        return okEnvelope(
          await service.disableRead(actor, routeId(params.id), input.revision),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .post(
      `${base}/:id/write/probe`,
      async ({ request, params, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service, actor, input } = await parseBody(request, smtpProbeSchema, true);
        return okEnvelope(
          await service.write.probe(actor, routeId(params.id), input),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .post(
      `${base}/:id/write`,
      async ({ request, params, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service, actor, input } = await parseBody(request, smtpUpsertSchema, true);
        return okEnvelope(
          await service.write.upsert(actor, routeId(params.id), input),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .post(
      `${base}/:id/write/revoke`,
      async ({ request, params, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service, actor, input } = await parseBody(request, smtpRevokeSchema, false);
        return okEnvelope(
          await service.write.revoke(actor, routeId(params.id), input.revision),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .post(
      `${base}/:id/disconnect`,
      async ({ request, params, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service, actor, input } = await parseBody(request, disconnectSchema, false);
        return okEnvelope(
          await service.disconnect(actor, routeId(params.id), input.revision),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    );
}
