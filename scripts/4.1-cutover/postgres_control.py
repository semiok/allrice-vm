"""Local PostgreSQL custody for an archive-only 4.1 release."""

import json
import os
from pathlib import Path
import re
import subprocess

from storage import Blocked, equal


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z_][a-z0-9_]{0,62}", value):
        raise Blocked("invalid PostgreSQL identifier")
    return '"' + value + '"'


class Postgres:
    def __init__(self, options, cutover_id):
        self.options = options
        self.archive = "allrice_a8_" + cutover_id.replace("-", "")
        self.parked_source = self.archive + "_source"
        self.legacy, self.candidate = options["legacy"], options["candidate"]
        self.publish = options.get("publishLegacyName", False)
        for name in ("legacy", "candidate", "operator", "runtime"):
            identifier(options[name])
        for name in ("legacyOid", "candidateOid"):
            if not re.fullmatch(r"[1-9][0-9]{0,9}", options[name]):
                raise Blocked("invalid PostgreSQL database OID")
        if type(self.publish) is not bool:
            raise Blocked("invalid name publication policy")
        if len({"postgres", self.archive, self.parked_source, options["legacy"], options["candidate"]}) != 5:
            raise Blocked("legacy, candidate and archive databases must be separate")
        if options["operator"] == options["runtime"]:
            raise Blocked("candidate runtime requires an independent PostgreSQL role")
        self.bin = Path(options["bin"])
        self.socket = Path(options["socket"])
        if not self.bin.is_absolute() or not self.socket.is_absolute():
            raise Blocked("PostgreSQL requires an explicit local socket and tool directory")
        if type(options["port"]) is not int or not 1 <= options["port"] <= 65535:
            raise Blocked("invalid PostgreSQL port")
        self.env = {
            "PATH": "/usr/bin:/bin",
            "HOME": "/var/empty",
            "LC_ALL": "C",
            "PGCONNECT_TIMEOUT": "5",
            "PGOPTIONS": "-c search_path=pg_catalog,public -c lock_timeout=5000 -c statement_timeout=180000",
        }

    def run(self, tool, args, *, database=None, sql=None):
        if database is not None:
            args = [
                "-w", "-h", str(self.socket), "-p", str(self.options["port"]),
                "-U", self.options["operator"], "-d", database, *args,
            ]
        try:
            completed = subprocess.run(
                [self.bin / tool, *args], input=sql, text=True, env=self.env,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                timeout=200, check=True,
            )
        except (OSError, subprocess.SubprocessError):
            raise Blocked(f"PostgreSQL {tool} failed") from None
        return completed.stdout.strip()

    def query(self, sql, database="postgres"):
        return self.run("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1"], database=database, sql=sql)

    def resolve_names(self):
        o = self.options
        namespaces = json.loads(self.query(f"""
            select json_build_array(
              (select datname from pg_database where oid={o["legacyOid"]}::oid),
              (select datname from pg_database where oid={o["candidateOid"]}::oid)
            );
        """))
        original = [o["legacy"], o["candidate"]]
        published = [self.parked_source, o["legacy"]]
        if namespaces != original and not (self.publish and namespaces == published):
            raise Blocked("cutover PostgreSQL identities no longer occupy their sealed names")
        self.legacy, self.candidate = namespaces

    def connection(self):
        return {**self.options, "candidate": self.candidate}

    def publish_names(self):
        self.require_legacy_closed()
        if not self.publish or self.legacy == self.parked_source:
            return
        source, candidate = identifier(self.legacy), identifier(self.candidate)
        parked = identifier(self.parked_source)
        # ALTER DATABASE RENAME refuses a connected source. Both names change
        # in one catalog transaction and the original database stays closed.
        self.query(f"""
            begin;
            alter database {source} rename to {parked};
            alter database {candidate} rename to {source};
            commit;
        """)
        self.require_legacy_closed()
        if self.legacy != self.parked_source:
            raise Blocked("candidate database name publication was not confirmed")

    def inspect(self):
        o = self.options
        return json.loads(self.query(f"""
            select json_build_object(
              'cluster', (select system_identifier::text from pg_control_system()),
              'legacyOid', (select oid::text from pg_database where datname='{self.legacy}'),
              'candidateOid', (select oid::text from pg_database where datname='{self.candidate}'),
              'legacyAcceptsConnections', (select datallowconn from pg_database where datname='{self.legacy}'),
              'legacySessions', (select count(*) from pg_stat_activity where datname='{self.legacy}'),
              'legacyPrepared', (select count(*) from pg_prepared_xacts where database='{self.legacy}'),
              'operatorSuperuser', (select rolsuper from pg_roles where rolname=current_user),
              'runtimeOwnsLegacy', pg_has_role('{o["runtime"]}',
                (select datdba from pg_database where datname='{self.legacy}'),'member'),
              'runtimeCurrent', exists(select from pg_roles where rolname='{o["runtime"]}' and rolcanlogin),
              'runtimePrivileged', exists(select from pg_roles where
                (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls
                  or rolname in ('pg_read_server_files','pg_write_server_files','pg_execute_server_program'))
                and pg_has_role('{o["runtime"]}',oid,'member')),
              'candidateOwner', (select pg_get_userbyid(datdba) from pg_database where datname='{self.candidate}'),
              'runtimeCanConnect', has_database_privilege('{o["runtime"]}','{self.candidate}','connect'),
              'unexpectedLogins', (select count(*) from pg_roles
                where rolcanlogin and not rolsuper and rolname<>'{o["runtime"]}'
                  and has_database_privilege(oid,'{self.candidate}','connect')),
              'runtimeCanCreate', has_database_privilege('{o["runtime"]}','{self.candidate}','create')
            );
        """))

    def require_identity(self):
        self.resolve_names()
        result = self.inspect()
        for name in ("cluster", "legacyOid", "candidateOid"):
            if self.options[name] != result[name]:
                raise Blocked("PostgreSQL cluster or database identity changed")
        if (
            not result["operatorSuperuser"] or not result["runtimeCurrent"]
            or result["runtimeOwnsLegacy"] or result["runtimePrivileged"]
            or not result["runtimeCanConnect"] or result["runtimeCanCreate"]
            or result["unexpectedLogins"]
            or result["candidateOwner"] != self.options["operator"]
        ):
            raise Blocked("candidate runtime PostgreSQL role is not isolated")
        role = self.options["runtime"]
        rights = json.loads(self.query(f"""
            select json_build_object(
              'read',has_table_privilege('{role}',c.oid,'select'),
              'write',has_table_privilege('{role}',c.oid,'insert,update,delete,truncate,trigger'),
              'owner',pg_has_role('{role}',c.relowner,'member'),
              'schemaOwner',pg_has_role('{role}',n.nspowner,'member'),
              'schemaCreate',has_schema_privilege('{role}',n.oid,'create')
            ) from pg_class c join pg_namespace n on n.oid=c.relnamespace
            where n.nspname='public' and c.relname='allrice_d_entry_cutover_gate';
        """, self.candidate))
        if rights != {"read": True, "write": False, "owner": False,
                      "schemaOwner": False, "schemaCreate": False}:
            raise Blocked("candidate runtime could modify operator-only cutover state")
        return result

    def freeze_legacy(self):
        self.require_identity()
        self.query(f'alter database {identifier(self.legacy)} allow_connections false;')
        if self.require_identity()["legacyAcceptsConnections"]:
            raise Blocked("old database connection fence did not commit")

    def require_legacy_closed(self):
        result = self.require_identity()
        if result["legacyAcceptsConnections"] or result["legacySessions"] or result["legacyPrepared"]:
            raise Blocked("old PostgreSQL sessions or prepared writes have not joined")
        return result

    def archive_catalog(self):
        return json.loads(self.query(f"""
            select coalesce((select json_build_object(
              'oid', oid::text, 'owner', pg_get_userbyid(datdba),
              'connectionLimit', datconnlimit, 'allowConnections', datallowconn,
              'marker', shobj_description(oid, 'pg_database'),
              'runtimeConnect', has_database_privilege('{self.options["runtime"]}',oid,'connect')
            ) from pg_database where datname='{self.archive}'), 'null'::json);
        """))

    def archive_database(self, store, plan):
        self.require_legacy_closed()
        marker = "allrice-a8:" + plan.key
        intent = {"plan": plan.key, "name": self.archive, "source": self.options["legacyOid"]}
        current = self.archive_catalog()
        recorded = store.read("pg-archive-intent.json")
        if recorded is None:
            if current is not None:
                raise Blocked("archive database name was occupied before cutover")
            store.write("pg-archive-intent.json", intent)
        elif not equal(recorded, intent):
            raise Blocked("archive database intent changed")
        archive = identifier(self.archive)
        if current is None:
            if store.read("pg-archive.json") is not None:
                raise Blocked("previously archived database is missing")
            self.query(f"""
                create database {archive} with template {identifier(self.legacy)}
                  owner {identifier(self.options["operator"])}
                  allow_connections false connection limit 0;
            """)
            current = self.archive_catalog()
        if current and current["marker"] is None and not current["allowConnections"]:
            # CREATE DATABASE may have committed before its acknowledgement.
            if current["owner"] != self.options["operator"] or current["connectionLimit"] != 0:
                raise Blocked("archive database identity differs from intent")
            self.query(f"""
                begin;
                revoke all on database {archive} from public;
                comment on database {archive} is '{marker}';
                alter database {archive} allow_connections true;
                commit;
            """)
            current = self.archive_catalog()
        if (
            not current or current["marker"] != marker or not current["allowConnections"]
            or current["connectionLimit"] != 0 or current["owner"] != self.options["operator"]
            or current["runtimeConnect"]
        ):
            raise Blocked("archive database is not operator-only")
        prior = store.read("pg-archive.json")
        if prior is None:
            store.write("pg-archive.json", current)
        elif not equal(prior, current):
            raise Blocked("archive database identity changed")
        return current

    def require_execution_join(self):
        value = json.loads(self.query("""
            select json_build_object(
              'writers', (select count(*) from allrice_runs
                where state in ('running','waiting_approval'))
                + (select count(*) from person_vm_admission_permits)
                + (select count(*) from person_virtual_machines where
                   phase not in ('cold','stopped','deleted') or lease_owner is not null
                   or jsonb_array_length(holds) <> 0),
              'schedules', (select count(*) from allrice_automation_runs where status='running')
                + (select count(*) from person_vm_scheduled_wakes
                   where state in ('claimed','ready','unknown') and revoked_at is null),
              'vms', (select coalesce(json_agg(json_build_object('id',vm_id::text,'tier',disk_tier)
                      order by vm_id), '[]'::json)
                      from person_virtual_machines where disk_retained)
            );
        """, self.archive))
        if value["writers"] or value["schedules"]:
            raise Blocked("old execution or scheduler retirement is unconfirmed")
        return value["vms"]

    def dump(self, output):
        self.run("pg_dump", ["-Fc", "--file", str(output)], database=self.archive)
        self.run("pg_restore", ["--list", str(output)])
        os.chmod(output, 0o600)
