-- O papel Funcionário (sem uso real) vira Portaria: só valida carteirinhas e registra entradas.
-- Renomeia no lugar, preservando quem já tinha o papel.
UPDATE "roles" SET "name" = 'PORTARIA' WHERE "name" = 'FUNCIONARIO'
  AND NOT EXISTS (SELECT 1 FROM "roles" WHERE "name" = 'PORTARIA');
INSERT INTO "roles" ("id", "name") SELECT 'role-portaria', 'PORTARIA'
  WHERE NOT EXISTS (SELECT 1 FROM "roles" WHERE "name" = 'PORTARIA');

DELETE FROM "role_permissions" WHERE "roleId" = (SELECT "id" FROM "roles" WHERE "name" = 'PORTARIA');
INSERT INTO "role_permissions" ("roleId", "permissionId")
SELECT r."id", p."id" FROM "roles" r JOIN "permissions" p ON p."key" IN ('access.view', 'access.manage')
WHERE r."name" = 'PORTARIA';

-- Rótulo do papel no histórico de auditoria.
DO $$ DECLARE def TEXT; BEGIN
  def := pg_get_functiondef('cisne_capture_activity_change()'::regprocedure);
  IF position('WHEN ''FUNCIONARIO'' THEN ''Funcionário''' IN def) > 0 THEN
    EXECUTE replace(def, 'WHEN ''FUNCIONARIO'' THEN ''Funcionário''', 'WHEN ''PORTARIA'' THEN ''Portaria''');
  END IF;
END $$;
