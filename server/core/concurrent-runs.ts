import { z } from 'zod';

/** The most runs a worker or a workspace may run at once, as a person sets it. */
export const concurrentRunsSchema = z
  .number()
  .int('Max concurrent runs is a whole number.')
  .min(1, 'Max concurrent runs is at least 1.');
