import { Pool } from 'pg';
import { enqueueDueFollowups } from '../../../src/features/followups/public.js';

const connectionString = process.env.FOLLOWUP_TEST_CONNECTION;
if (!connectionString) throw new Error('isolated PostgreSQL connection is required');
const pool = new Pool({ connectionString, max: 1 });
try {
  await enqueueDueFollowups(pool);
} finally {
  await pool.end();
}
