import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

const WINDOWS = process.platform === 'win32';

export function isFile(filename, mode = constants.R_OK) {
  if (!filename) return false;
  try {
    accessSync(filename, mode);
    return statSync(filename).isFile();
  } catch {
    return false;
  }
}

export function pathDirectories(source = process.env) {
  const raw = WINDOWS
    ? Object.entries(source)
        .filter(([key]) => key.toUpperCase() === 'PATH')
        .map(([, value]) => value)
        .filter(Boolean)
        .join(path.delimiter)
    : (source.PATH ?? '');
  return raw.split(path.delimiter)
    .map((directory) => directory.replace(/^"|"$/g, ''))
    .filter((directory) => WINDOWS ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(directory) : path.isAbsolute(directory));
}

export function executable(command) {
  const names = WINDOWS && !path.extname(command) ? [`${command}.exe`, `${command}.com`] : [command];
  const candidates = path.isAbsolute(command)
    ? names : pathDirectories().flatMap((dir) => names.map((name) => path.join(dir, name)));
  return candidates.find((candidate) => (!WINDOWS || /\.(?:exe|com)$/i.test(candidate)) && isFile(candidate, constants.X_OK)) ?? '';
}
