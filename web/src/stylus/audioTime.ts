export { formatClockMs } from '@shared/audioClock';

export function mediaInterval(url: string, [start, end]: [number, number]) {
  return url + '#t=' + start / 1000 + ',' + end / 1000;
}
