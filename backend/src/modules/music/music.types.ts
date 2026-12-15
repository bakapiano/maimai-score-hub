import type { ChartPayload, MusicRow } from '../../common/pg/schema';

export type { ChartPayload };

export type ChartNotesSD = {
  tap: number;
  hold: number;
  slide: number;
  break: number;
};

export type ChartNotesDX = ChartNotesSD & {
  touch: number;
};

export type ChartNotes = ChartNotesSD | ChartNotesDX;

export interface SongMetadata {
  title?: string;
  artist?: string;
  category?: string;
  bpm?: number | string | null;
  from?: string | null;
  isNew?: boolean;
}

/** PG `musics` row (replaces the former Mongoose `MusicEntity` document). */
export type MusicEntity = MusicRow;
