/*
 * Absolute locations of machine-local material. Deriving them from this module keeps
 * the value independent of the process working directory, which differs between a root
 * script and pnpm --filter runs.
 */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
export const localDirectory = resolve(repositoryRoot, '.local');
export const secretsFile = resolve(localDirectory, 'secrets.env');
export const bootstrapFile = resolve(localDirectory, 'admin-bootstrap.txt');
