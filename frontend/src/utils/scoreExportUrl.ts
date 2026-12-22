export function appendExportDeliveryUrl(path: string): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}delivery=url`;
}

export function buildHistoryScoreExportPath(input: {
  selectedDay: string;
  start: number;
  end: number;
  timeZone: string;
  dayStartHour: number;
  keyChangesOnly: boolean;
}): string {
  const params = new URLSearchParams({
    date: input.selectedDay,
    start: String(input.start),
    end: String(input.end),
    timeZone: input.timeZone,
    dayStartHour: String(input.dayStartHour),
    keyChangesOnly: String(input.keyChangesOnly),
  });
  return `/me/score-exports/history?${params}`;
}
