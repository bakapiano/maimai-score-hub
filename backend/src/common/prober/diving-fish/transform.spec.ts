import { convertDivingFishItemToDocument } from './transform';

describe('convertDivingFishItemToDocument version mapping', () => {
  it('maps maimai でらっくす CiRCLE to 舞萌DX 2027', () => {
    const doc = convertDivingFishItemToDocument(
      {
        id: '12345',
        title: 'CiRCLE Test Song',
        type: 'DX',
        level: ['13+'],
        ds: [13.7],
        charts: [{ notes: [100, 50, 20, 10, 5] }],
        basic_info: {
          artist: 'Test Artist',
          genre: '舞萌',
          bpm: 180,
          from: 'maimai でらっくす CiRCLE',
          is_new: true,
        },
      },
      new Date('2026-12-16T00:00:00.000Z'),
    );

    expect(doc.version).toBe('舞萌DX 2027');
  });
});
