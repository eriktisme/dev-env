import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { ComposeConfig, ComposeProject } from './compose.ts'
import { composeExec } from './compose.ts'

// Copies taken once per container restore in a fraction of a second, where a new container reruns initdb and its init scripts.
const SNAPSHOT_PREFIX = 'dev_env_empty_'

// The official image trusts its local socket, and a password covers an image that does not.
const PSQL = [
  'sh',
  '-c',
  'PGPASSWORD="$POSTGRES_PASSWORD" exec psql --no-psqlrc --quiet --tuples-only --no-align --set ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname template1 --set fingerprint="$0"',
]

const IS_SNAPSHOT = `datname LIKE '${SNAPSHOT_PREFIX.replaceAll('_', '\\_')}%'`

const SNAPSHOT_SCRIPT = `
SELECT format('CREATE DATABASE %I TEMPLATE %I OWNER %I', '${SNAPSHOT_PREFIX}' || oid, datname, pg_get_userbyid(datdba))
  FROM pg_database WHERE datallowconn AND NOT datistemplate AND NOT ${IS_SNAPSHOT} \\gexec
-- A copy takes neither the access rights nor the settings of its database, so they are carried by hand.
UPDATE pg_database copy SET datacl = original.datacl
  FROM pg_database original WHERE copy.datname = '${SNAPSHOT_PREFIX}' || original.oid;
INSERT INTO pg_db_role_setting
  SELECT copy.oid, setting.setrole, setting.setconfig FROM pg_db_role_setting setting
  JOIN pg_database original ON original.oid = setting.setdatabase
  JOIN pg_database copy ON copy.datname = '${SNAPSHOT_PREFIX}' || original.oid;
SELECT format('COMMENT ON DATABASE %I IS %L', copy.datname, json_build_object(
    'database', original.datname,
    'fingerprint', :'fingerprint',
    'roles', (SELECT json_agg(rolname) FROM pg_roles))),
  format('ALTER DATABASE %I WITH ALLOW_CONNECTIONS false IS_TEMPLATE true', copy.datname)
  FROM pg_database copy JOIN pg_database original ON copy.datname = '${SNAPSHOT_PREFIX}' || original.oid \\gexec
`

const SNAPSHOTS = `(SELECT oid, datname, datdba, datacl, shobj_description(oid, 'pg_database')::json AS about
  FROM pg_database WHERE ${IS_SNAPSHOT}) snapshot`

const RESTORE_SCRIPT = `
SELECT count(*) > 0 AND coalesce(bool_and(about->>'fingerprint' = :'fingerprint'), false) AS fresh FROM ${SNAPSHOTS} \\gset
\\if :fresh
SELECT CASE WHEN datistemplate THEN format('ALTER DATABASE %I IS_TEMPLATE false', datname) END,
  format('DROP DATABASE %I WITH (FORCE)', datname)
  FROM pg_database WHERE datname NOT IN ('template0', 'template1') AND NOT ${IS_SNAPSHOT} \\gexec
SELECT format('DROP OWNED BY %I', rolname), format('DROP ROLE %I', rolname) FROM pg_roles
  WHERE rolname NOT IN (SELECT json_array_elements_text(about->'roles') FROM (SELECT about FROM ${SNAPSHOTS} LIMIT 1) one) \\gexec
SELECT format('CREATE DATABASE %I TEMPLATE %I OWNER %I', about->>'database', datname, pg_get_userbyid(datdba))
  FROM ${SNAPSHOTS} \\gexec
UPDATE pg_database restored SET datacl = snapshot.datacl
  FROM ${SNAPSHOTS} WHERE restored.datname = snapshot.about->>'database';
INSERT INTO pg_db_role_setting
  SELECT restored.oid, setting.setrole, setting.setconfig FROM pg_db_role_setting setting
  JOIN ${SNAPSHOTS} ON snapshot.oid = setting.setdatabase
  JOIN pg_database restored ON restored.datname = snapshot.about->>'database';
SELECT 'restored';
\\else
SELECT 'stale';
\\endif
`

const contentsOf = (path: string): string => {
  if (!existsSync(path)) return 'missing'
  if (!statSync(path).isDirectory()) return readFileSync(path, 'base64')
  return readdirSync(path)
    .toSorted()
    .map((entry) => `${entry}:${contentsOf(join(path, entry))}`)
    .join('\n')
}

// Mounted files count, such as init scripts, so a lane an earlier run left running is recreated once they change.
export const fingerprintOf = (
  config: ComposeConfig,
  service: string
): string => {
  const definition = config.services?.[service] ?? {}
  const mounted = (definition.volumes ?? [])
    .filter((mount) => mount.type === 'bind' && mount.source !== undefined)
    .map((mount) => `${mount.source}=${contentsOf(mount.source ?? '')}`)
  return createHash('sha256')
    .update(JSON.stringify(definition))
    .update(mounted.join('\n'))
    .digest('hex')
}

/** Run on a fresh, healthy container, before anything else connects to it. */
export const snapshotPostgres = async (
  project: ComposeProject,
  service: string,
  fingerprint: string
): Promise<void> => {
  await composeExec(project, service, [...PSQL, fingerprint], SNAPSHOT_SCRIPT)
}

/** False, changing nothing, when there is no snapshot of this fingerprint. */
export const restorePostgres = async (
  project: ComposeProject,
  service: string,
  fingerprint: string
): Promise<boolean> => {
  const output = await composeExec(
    project,
    service,
    [...PSQL, fingerprint],
    RESTORE_SCRIPT
  )
  return output.trim().endsWith('restored')
}
