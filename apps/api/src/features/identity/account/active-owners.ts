/** Read-only owner ID projection for feature statements that must check identity in one snapshot. */
export const activeOwnerIds = `SELECT u.id FROM users u
  WHERE u.status='active' AND EXISTS (
    SELECT 1 FROM identity_account_admissions a WHERE a.user_id=u.id
  )`;
