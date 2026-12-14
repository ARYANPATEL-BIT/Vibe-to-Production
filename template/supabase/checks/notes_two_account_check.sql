-- Two-account test for the notes table. Paste into the SQL Editor after the migration and run.
-- Everything happens in one transaction that is rolled back: it leaves no data behind.
-- Success prints "notes RLS: all checks passed"; any failure stops with an error naming the check.
begin;

insert into auth.users (id, email) values
  ('00000000-0000-4000-a000-00000000000a', 'rls-test-a@example.invalid'),
  ('00000000-0000-4000-a000-00000000000b', 'rls-test-b@example.invalid');

do $$
declare
  a constant uuid := '00000000-0000-4000-a000-00000000000a';
  b constant uuid := '00000000-0000-4000-a000-00000000000b';
  n int;
  refused boolean;
begin
  -- Grants: authenticated gets exactly select, insert, delete; anon gets nothing.
  select count(*) into n from information_schema.role_table_grants
   where table_schema = 'public' and table_name = 'notes' and grantee = 'authenticated'
     and privilege_type not in ('SELECT', 'INSERT', 'DELETE');
  if n > 0 then raise exception 'FAIL: authenticated holds extra privileges on notes (update/truncate/...)'; end if;
  select count(*) into n from information_schema.role_table_grants
   where table_schema = 'public' and table_name = 'notes' and grantee = 'anon';
  if n > 0 then raise exception 'FAIL: anon holds privileges on notes'; end if;

  -- Account A writes a note.
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', a::text, true);
  insert into public.notes (content) values ('A''s private note');

  -- Account B tries everything against it.
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', b::text, true);
  select count(*) into n from public.notes where user_id = a;
  if n <> 0 then raise exception 'FAIL: B can read A''s notes'; end if;
  -- Two deletes: with a filter, and with none (no WHERE means no SELECT policy in the way).
  delete from public.notes where user_id = a;
  delete from public.notes;

  refused := false;
  begin
    insert into public.notes (content, user_id) values ('forged', a);
  exception when insufficient_privilege then refused := true;  -- RLS violations raise 42501 too
  end;
  if not refused then raise exception 'FAIL: B inserted a note as A'; end if;

  refused := false;
  begin
    update public.notes set content = 'changed' where user_id = a;
  exception when insufficient_privilege then refused := true;
  end;
  if not refused then raise exception 'FAIL: B was allowed to run UPDATE on notes'; end if;

  refused := false;
  begin
    truncate public.notes;
  exception when insufficient_privilege then refused := true;
  end;
  if not refused then raise exception 'FAIL: B can TRUNCATE notes (RLS does not apply to TRUNCATE)'; end if;

  -- Back as A: the note must have survived all of that.
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', a::text, true);
  select count(*) into n from public.notes where content = 'A''s private note';
  if n <> 1 then raise exception 'FAIL: B deleted or changed A''s note'; end if;

  -- Signed out: nothing at all.
  set local role anon;
  refused := false;
  begin
    perform count(*) from public.notes;
  exception when insufficient_privilege then refused := true;
  end;
  if not refused then raise exception 'FAIL: anon can query notes'; end if;

  reset role;
  raise notice 'notes RLS: all checks passed';
end;
$$;

rollback;
