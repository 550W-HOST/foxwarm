import { writeFileSync } from 'node:fs';
import { definitions } from '../src/profile.js';

writeFileSync(process.argv[2], JSON.stringify(definitions()));