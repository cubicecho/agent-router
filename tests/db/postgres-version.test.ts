import path from 'node:path';
import { checkPostgresVersion } from '@cubicecho/server-kit/testing';

checkPostgresVersion({ root: path.resolve(import.meta.dirname, '../..') });
