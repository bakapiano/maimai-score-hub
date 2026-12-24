import { initContract } from '@ts-rest/core';
import { z } from 'zod';

import {
  CreateSavedScoreViewSchema,
  ParseScoreViewRequestSchema,
  ParseScoreViewResponseSchema,
  SavedScoreViewSchema,
  UpdateSavedScoreViewSchema,
} from './score-view.schema';

const c = initContract();

export const scoreViewContract = c.router({
  parse: {
    method: 'POST',
    path: '/me/score-views/parse',
    body: ParseScoreViewRequestSchema,
    responses: {
      200: ParseScoreViewResponseSchema,
    },
  },
  list: {
    method: 'GET',
    path: '/me/score-views',
    responses: {
      200: z.object({ views: z.array(SavedScoreViewSchema) }),
    },
  },
  create: {
    method: 'POST',
    path: '/me/score-views',
    body: CreateSavedScoreViewSchema,
    responses: {
      201: SavedScoreViewSchema,
    },
  },
  update: {
    method: 'PATCH',
    path: '/me/score-views/:id',
    pathParams: z.object({ id: z.string().min(1) }),
    body: UpdateSavedScoreViewSchema,
    responses: {
      200: SavedScoreViewSchema,
    },
  },
  remove: {
    method: 'DELETE',
    path: '/me/score-views/:id',
    pathParams: z.object({ id: z.string().min(1) }),
    body: c.noBody(),
    responses: {
      200: z.object({ ok: z.literal(true) }),
    },
  },
});
