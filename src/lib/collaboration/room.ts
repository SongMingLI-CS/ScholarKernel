export function parseRoomName(room: string) {
  return /^document:([a-zA-Z0-9_-]{1,128})$/.exec(room)?.[1] ?? null
}
