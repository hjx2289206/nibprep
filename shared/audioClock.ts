// Media, cues and saved positions use absolute milliseconds. Only display is relative.
export function formatClockMs(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

