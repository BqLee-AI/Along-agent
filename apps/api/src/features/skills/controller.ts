import {
  SkillDeleteResultSchema,
  SkillDeleteSchema,
  SkillDetailSchema,
  SkillDisableSchema,
  SkillEnableSchema,
  SkillImportPreviewSchema,
  SkillInputSchema,
  SkillListPageSchema,
  SkillToolsDetailSchema,
  SkillToolsImportPreviewSchema,
  SkillToolsListPageSchema,
  SkillUpdateSchema,
} from '@along/contracts';
import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import { z } from 'zod';
import { idempotencyKeyOf, queryOf, type HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { literalUuidAt } from '../../http/request/path.js';
import { notReady, validationError } from '../../platform/errors.js';
import { invalidSkill, parseSkillFields, parseSkillFile, readSkillFile } from './import.js';
import {
  createPersonalSkill,
  deletePersonalSkill,
  disablePersonalSkill,
  enablePersonalSkill,
  getPersonalSkill,
  listPersonalSkills,
  skillToolsFormat,
  skillToolsReply,
  updatePersonalSkill,
} from './public.js';

const root = '/api/v1/skills';
const detailResponse = responses(z.union([SkillDetailSchema, SkillToolsDetailSchema]));
function toolsFormatOf(request: Request) {
  return skillToolsFormat(queryOf(request).format);
}
export const skillWriteScopes = [root] as const;
export function isSkillPatch(method: string, pathname: string) {
  return method === 'PATCH' && (pathname === root || pathname.startsWith(`${root}/`));
}

function skillId(path: string) {
  return literalUuidAt(path, 3, 'skill not found');
}

function isSkillFile(request: Request) {
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  return (
    mediaType === 'text/markdown' ||
    mediaType === 'text/plain' ||
    mediaType === 'application/octet-stream'
  );
}

export function createSkillController(pool: Pool | null, access: HttpAccess) {
  function db() {
    if (!pool) throw notReady();
    return pool;
  }
  const json = access.parser({ ready: db });
  const file = async ({ request }: { request: Request }) => {
    await access.csrf(request, await access.requireActor(request));
    if (!isSkillFile(request)) throw invalidSkill('SKILL.md must be sent as a raw UTF-8 file');
    return readSkillFile(request);
  };

  return new Elysia({ name: 'skills', strictPath: true })
    .resolve({ as: 'local' }, async ({ request }) => ({
      actor: await access.requireActor(request),
      requestId: access.requestId(request),
    }))
    .get(
      root,
      async ({ actor, request, requestId }) => {
        const { format, ...query } = queryOf(request);
        const full = skillToolsFormat(format);
        const page = await listPersonalSkills(db(), actor.ownerId, query);
        return okEnvelope(
          { ...page, items: page.items.map((item) => skillToolsReply(item, full)) },
          requestId,
        );
      },
      { response: responses(z.union([SkillListPageSchema, SkillToolsListPageSchema])) },
    )
    .get(
      `${root}/:id`,
      async ({ actor, path, request, requestId }) => {
        const full = toolsFormatOf(request);
        return okEnvelope(
          skillToolsReply(await getPersonalSkill(db(), actor.ownerId, skillId(path)), full),
          requestId,
        );
      },
      { response: detailResponse },
    )
    .post(
      `${root}/actions/preview-import`,
      ({ body, request, requestId }) =>
        okEnvelope(
          skillToolsReply(parseSkillFile(body as string), toolsFormatOf(request)),
          requestId,
        ),
      {
        parse: file,
        response: responses(z.union([SkillImportPreviewSchema, SkillToolsImportPreviewSchema])),
      },
    )
    .post(
      root,
      async ({ actor, body, request, requestId }) => {
        const key = idempotencyKeyOf(request);
        if (!key || key.length > 200) throw validationError('invalid idempotency key');
        const full = toolsFormatOf(request);
        const input = isSkillFile(request)
          ? (body as string)
          : parseSkillFields(SkillInputSchema, body);
        return okEnvelope(
          skillToolsReply(await createPersonalSkill(db(), actor, key, input), full),
          requestId,
        );
      },
      {
        parse: (context) => (isSkillFile(context.request) ? file(context) : json(context)),
        response: detailResponse,
      },
    )
    .patch(
      `${root}/:id`,
      async ({ actor, body, path, request, requestId }) => {
        const full = toolsFormatOf(request);
        const id = skillId(path);
        const { expected_revision, ...input } = parseSkillFields(SkillUpdateSchema, body);
        return okEnvelope(
          skillToolsReply(
            await updatePersonalSkill(db(), actor, id, expected_revision, input),
            full,
          ),
          requestId,
        );
      },
      { parse: json, response: detailResponse },
    )
    .post(
      `${root}/:id/actions/disable`,
      async ({ actor, body, path, request, requestId }) => {
        const full = toolsFormatOf(request);
        const id = skillId(path);
        const { expected_revision } = parseSkillFields(SkillDisableSchema, body);
        return okEnvelope(
          skillToolsReply(await disablePersonalSkill(db(), actor, id, expected_revision), full),
          requestId,
        );
      },
      { parse: json, response: detailResponse },
    )
    .post(
      `${root}/:id/actions/enable`,
      async ({ actor, body, path, request, requestId }) => {
        const full = toolsFormatOf(request);
        const id = skillId(path);
        const { expected_revision } = parseSkillFields(SkillEnableSchema, body);
        return okEnvelope(
          skillToolsReply(await enablePersonalSkill(db(), actor, id, expected_revision), full),
          requestId,
        );
      },
      { parse: json, response: detailResponse },
    )
    .post(
      `${root}/:id/actions/delete`,
      async ({ actor, body, path, requestId }) => {
        const id = skillId(path);
        const { expected_revision } = parseSkillFields(SkillDeleteSchema, body);
        return okEnvelope(await deletePersonalSkill(db(), actor, id, expected_revision), requestId);
      },
      { parse: json, response: responses(SkillDeleteResultSchema) },
    );
}
