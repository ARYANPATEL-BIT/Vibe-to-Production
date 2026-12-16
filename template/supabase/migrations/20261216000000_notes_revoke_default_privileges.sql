-- Fixes projects that ran 20261102000000_create_notes.sql before 15 December 2026.
-- That version revoked privileges from anon only, so authenticated kept every default
-- privilege on notes, including UPDATE and TRUNCATE (TRUNCATE ignores RLS).
-- The original file now does this itself; projects that already ran it never run it again,
-- so the fix lives here. On a project that's already right, this changes nothing.
revoke all on public.notes from anon, authenticated;
grant select, insert, delete on public.notes to authenticated;
