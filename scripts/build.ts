import { join, resolve } from 'node:path';
import { buildBundle } from './lib/bundle';

const distDir = join(resolve(import.meta.dir, '..'), 'dist');
const app = await buildBundle(distDir);
console.log(app);
