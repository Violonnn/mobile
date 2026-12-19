import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const executeFile = promisify(execFile);
const projectRoot = path.resolve(import.meta.dirname, '..');
const supabaseDirectory = path.join(projectRoot, 'supabase');
const functionsDirectory = path.join(supabaseDirectory, 'functions');
const lockFile = path.join(functionsDirectory, 'deno.lock');
const sharedConfigFile = path.join(functionsDirectory, 'deno.json');
const configFile = path.join(supabaseDirectory, 'config.toml');
const denoEnvironment = {
  ...process.env,
  DENO_TLS_CA_STORE: process.env.DENO_TLS_CA_STORE ?? 'system',
};

type FunctionConfig = {
  name: string;
  entrypoint: string;
  importMap: string;
};

function resolveFunctionPath(configuredPath: string, propertyName: string): string {
  const absolutePath = path.resolve(supabaseDirectory, configuredPath);
  const relativePath = path.relative(functionsDirectory, absolutePath);
  const escapesFunctionDirectory = relativePath === '..'
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath);

  assert.ok(!escapesFunctionDirectory, `${propertyName} must stay under supabase/functions: ${configuredPath}`);
  return absolutePath;
}

async function readConfiguredFunctions(): Promise<FunctionConfig[]> {
  const configContents = await readFile(configFile, 'utf8');
  const functionConfigs = new Map<string, Partial<FunctionConfig>>();
  let currentFunction: string | null = null;

  for (const line of configContents.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    const sectionMatch = /^\[functions\.([a-zA-Z0-9_-]+)\]$/.exec(trimmedLine);

    if (sectionMatch) {
      currentFunction = sectionMatch[1] ?? null;
      assert.ok(!functionConfigs.has(currentFunction), `Duplicate function section: ${currentFunction}`);
      functionConfigs.set(currentFunction, { name: currentFunction });
      continue;
    }

    if (trimmedLine.startsWith('[')) {
      currentFunction = null;
      continue;
    }

    if (!currentFunction) continue;

    const propertyMatch = /^(entrypoint|import_map)\s*=\s*"([^"]+)"\s*(?:#.*)?$/.exec(trimmedLine);
    if (!propertyMatch) continue;

    const propertyName = propertyMatch[1];
    const propertyValue = propertyMatch[2];
    const functionConfig = functionConfigs.get(currentFunction);

    assert.ok(functionConfig, `Function config disappeared while parsing: ${currentFunction}`);
    assert.ok(propertyValue, `Missing ${propertyName} for function ${currentFunction}`);

    if (propertyName === 'entrypoint') {
      functionConfig.entrypoint = propertyValue;
    } else {
      functionConfig.importMap = propertyValue;
    }
  }

  const configuredFunctions: FunctionConfig[] = [];
  for (const [name, functionConfig] of functionConfigs) {
    assert.ok(functionConfig.entrypoint, `Function ${name} has no configured entrypoint in supabase/config.toml`);
    assert.ok(functionConfig.importMap, `Function ${name} has no configured import map in supabase/config.toml`);
    configuredFunctions.push({
      name,
      entrypoint: functionConfig.entrypoint,
      importMap: functionConfig.importMap,
    });
  }

  assert.ok(configuredFunctions.length > 0, 'No Edge Functions were found in supabase/config.toml');
  return configuredFunctions;
}

async function readRepositoryEntrypoints(): Promise<Set<string>> {
  const functionDirectories = await readdir(functionsDirectory, { withFileTypes: true });
  const entrypoints = new Set<string>();

  for (const functionDirectory of functionDirectories) {
    if (!functionDirectory.isDirectory()) continue;

    const entrypoint = path.join(functionsDirectory, functionDirectory.name, 'index.ts');
    try {
      await access(entrypoint);
      entrypoints.add(path.relative(supabaseDirectory, entrypoint).split(path.sep).join('/'));
    } catch {
      // Shared helper directories do not have entrypoints and are not functions.
    }
  }

  return entrypoints;
}

async function checkFunction(functionConfig: FunctionConfig): Promise<void> {
  const entrypoint = resolveFunctionPath(functionConfig.entrypoint, 'entrypoint');
  const importMap = resolveFunctionPath(functionConfig.importMap, 'import_map');
  await access(entrypoint);
  await access(importMap);

  console.log(`Checking ${functionConfig.name}: ${functionConfig.entrypoint}`);
  try {
    // Apply the deployed import map without replacing the shared lock's workspace dependencies.
    const result = await executeFile('deno', [
      'check',
      '--no-config',
      '--import-map', importMap,
      '--lock', lockFile,
      '--frozen',
      entrypoint,
    ], {
      cwd: projectRoot,
      timeout: 180_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: denoEnvironment,
    });

    if (result.stdout.trim()) console.log(result.stdout.trim());
    if (result.stderr.trim()) console.log(result.stderr.trim());
    console.log(`PASS ${functionConfig.name}`);
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string };
    console.error(`FAIL ${functionConfig.name}`);
    if (failure.stdout?.trim()) console.error(failure.stdout.trim());
    if (failure.stderr?.trim()) console.error(failure.stderr.trim());
    throw new Error(`Deno type checking failed for ${functionConfig.name}.`, { cause: error });
  }
}

async function checkSharedLockfile(): Promise<void> {
  console.log('Checking shared Edge Function imports and Deno lockfile');
  try {
    const result = await executeFile('deno', [
      'install',
      '--config', sharedConfigFile,
      '--lock', lockFile,
      '--frozen',
      '--lockfile-only',
    ], {
      cwd: projectRoot,
      timeout: 180_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: denoEnvironment,
    });

    if (result.stdout.trim()) console.log(result.stdout.trim());
    if (result.stderr.trim()) console.log(result.stderr.trim());
    console.log('PASS shared imports and Deno lockfile');
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string };
    if (failure.stdout?.trim()) console.error(failure.stdout.trim());
    if (failure.stderr?.trim()) console.error(failure.stderr.trim());
    throw new Error('The shared Edge Function imports and Deno lockfile are inconsistent.', { cause: error });
  }
}

const configuredFunctions = await readConfiguredFunctions();
const repositoryEntrypoints = await readRepositoryEntrypoints();
const configuredEntrypoints = new Set(configuredFunctions.map((functionConfig) =>
  path.normalize(functionConfig.entrypoint).split(path.sep).join('/').replace(/^\.\//, '')
));
const unconfiguredEntrypoints = [...repositoryEntrypoints].filter((entrypoint) => !configuredEntrypoints.has(entrypoint));

assert.deepEqual(
  unconfiguredEntrypoints,
  [],
  `Every supabase/functions/*/index.ts entrypoint must be listed in supabase/config.toml: ${unconfiguredEntrypoints.join(', ')}`,
);

await access(lockFile);
await checkSharedLockfile();
for (const functionConfig of configuredFunctions) {
  await checkFunction(functionConfig);
}

console.log(`All ${configuredFunctions.length} configured Edge Functions passed Deno type checking.`);
