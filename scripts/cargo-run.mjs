import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifestPath = join(rootDir, 'rust', 'Cargo.toml');

function pickLatestDir(base) {
  if (!existsSync(base)) return null;
  const dirs = readdirSync(base, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort()
    .reverse();
  return dirs.length ? join(base, dirs[0]) : null;
}

function enrichWindowsMsvcEnv(env) {
  if (process.platform !== 'win32') return env;
  const next = { ...env };

  // Find latest VS 2022/2019 BuildTools / Community / Professional / Enterprise MSVC toolset
  const vsRoots = [
    'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools',
    'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community',
    'C:\\Program Files\\Microsoft Visual Studio\\2022\\Professional',
    'C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise',
    'C:\\Program Files (x86)\\Microsoft Visual Studio\\2019\\BuildTools',
  ];
  let vcDir = null;
  for (const r of vsRoots) {
    const candidate = pickLatestDir(join(r, 'VC', 'Tools', 'MSVC'));
    if (candidate && existsSync(join(candidate, 'bin', 'Hostx64', 'x64', 'link.exe'))) {
      vcDir = candidate;
      break;
    }
  }

  const sdkRoot = 'C:\\Program Files (x86)\\Windows Kits\\10';
  const sdkLibDir = pickLatestDir(join(sdkRoot, 'Lib'));
  const sdkVer = sdkLibDir ? sdkLibDir.split(/[\\/]/).pop() : null;

  if (vcDir) {
    const vcBin = join(vcDir, 'bin', 'Hostx64', 'x64');
    const sdkBin = sdkVer ? join(sdkRoot, 'bin', sdkVer, 'x64') : '';
    const extraPath = [vcBin, sdkBin].filter(Boolean).join(';');
    next.PATH = `${extraPath};${next.PATH || next.Path || ''}`;

    const libs = [join(vcDir, 'lib', 'x64')];
    const includes = [join(vcDir, 'include')];
    if (sdkVer) {
      libs.push(join(sdkRoot, 'Lib', sdkVer, 'um', 'x64'));
      libs.push(join(sdkRoot, 'Lib', sdkVer, 'ucrt', 'x64'));
      includes.push(join(sdkRoot, 'Include', sdkVer, 'ucrt'));
      includes.push(join(sdkRoot, 'Include', sdkVer, 'um'));
      includes.push(join(sdkRoot, 'Include', sdkVer, 'shared'));
    }
    next.LIB = [next.LIB, ...libs].filter(Boolean).join(';');
    next.INCLUDE = [next.INCLUDE, ...includes].filter(Boolean).join(';');
  }
  return next;
}

const cargoArgs = process.argv.slice(2);
if (!cargoArgs.includes('--manifest-path')) {
  // Insert --manifest-path right after the cargo subcommand (e.g. build / test / run)
  const sub = cargoArgs[0] || 'check';
  const rest = cargoArgs.slice(1);
  cargoArgs.splice(0, cargoArgs.length, sub, '--manifest-path', manifestPath, ...rest);
}

const result = spawnSync('cargo', cargoArgs, {
  cwd: rootDir,
  env: enrichWindowsMsvcEnv(process.env),
  stdio: 'inherit',
});

process.exit(result.status ?? 1);
