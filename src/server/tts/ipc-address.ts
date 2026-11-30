import path from 'node:path';

export function voiceIpcPaths(dataDir: string) {
  const runtime = path.join(dataDir, 'runtime');
  return { socket: path.join(runtime, 'voice.sock'), token: path.join(runtime, 'voice.token') };
}
