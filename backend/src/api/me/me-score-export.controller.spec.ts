import { ScoreHistoryExportQuerySchema } from '@maimai-score-hub/shared';
import type { Request, Response } from 'express';

import { MeScoreExportController } from './me-score-export.controller';

describe('MeScoreExportController.history', () => {
  it('returns JSON { url, filename } when delivery=url is validated via ScoreHistoryExportQuerySchema', async () => {
    const exporter = {
      deliverScoreHistoryImage: jest.fn().mockResolvedValue({
        mode: 'url',
        url: 'https://export-cdn.maiscorehub.bakapiano.com/exports/20261222/abc.jpg?auth_key=test',
        filename: 'score-history-2026-12-22.jpg',
      }),
    };
    const controller = new MeScoreExportController(exporter as never);

    const parsedQuery = ScoreHistoryExportQuerySchema.parse({
      date: '2026-12-22',
      start: '1797890400000',
      end: '1797976800000',
      timeZone: 'Asia/Shanghai',
      dayStartHour: '6',
      keyChangesOnly: 'false',
      delivery: 'url',
    });

    const req = {
      user: { friendCode: '123456789012345' },
    } as unknown as Request;
    const setHeader = jest.fn();
    const json = jest.fn();
    const redirect = jest.fn();
    const end = jest.fn();
    const res = {
      setHeader,
      json,
      redirect,
      end,
    } as unknown as Response;

    await controller.history(req as never, res, parsedQuery, undefined);

    expect(exporter.deliverScoreHistoryImage).toHaveBeenCalledWith(
      '123456789012345',
      parsedQuery,
      'jpeg',
      'score-history-2026-12-22.jpg',
    );
    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(json).toHaveBeenCalledWith({
      url: 'https://export-cdn.maiscorehub.bakapiano.com/exports/20261222/abc.jpg?auth_key=test',
      filename: 'score-history-2026-12-22.jpg',
    });
    expect(redirect).not.toHaveBeenCalled();
  });
});
