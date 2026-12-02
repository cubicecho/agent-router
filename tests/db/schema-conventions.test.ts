import { checkSchemaConventions } from '@cubicecho/server-kit/testing';
import * as dbSchema from '../../server/db/schema.ts';

checkSchemaConventions(dbSchema, {
  derived: {
    run_events:
      'The router writes it from a run, nothing references a row, and GraphQL reads it only through Run.events. Its key is the run and the seq.',
  },
});
