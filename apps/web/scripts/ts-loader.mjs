import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const appsWebDir = path.resolve(process.cwd(), 'apps/web');

export async function resolve(specifier, context, nextResolve) {
  let targetPath = null;

  if (specifier.startsWith('@/')) {
    targetPath = path.resolve(appsWebDir, specifier.slice(2));
  } else if (specifier.startsWith('.') && context.parentURL) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    targetPath = path.resolve(parentDir, specifier);
  }

  if (targetPath) {
    if (!path.extname(targetPath)) {
      if (fs.existsSync(targetPath + '.ts')) {
        return nextResolve(pathToFileURL(targetPath + '.ts').href, context);
      }
      if (fs.existsSync(targetPath + '.tsx')) {
        return nextResolve(pathToFileURL(targetPath + '.tsx').href, context);
      }
      if (fs.existsSync(path.join(targetPath, 'index.ts'))) {
        return nextResolve(pathToFileURL(path.join(targetPath, 'index.ts')).href, context);
      }
    } else if (fs.existsSync(targetPath)) {
      return nextResolve(pathToFileURL(targetPath).href, context);
    }
  }

  return nextResolve(specifier, context);
}
