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
        for name in ("legacy", "candidate", "operator", "runtime"):
            identifier(options[name])
        if len({"postgres", self.archive, options["legacy"], options["candidate"]}) != 4:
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

    def inspect(self):
        o = self.options
        return json.loads(self.query(f"""
            select json_build_object(
              'cluster', (select system_identifier::text from pg_control_system()),
              'legacyOid', (select oid::text from pg_database where datname='{o["legacy"]}'),
              'candidateOid', (select oid::text from pg_database where datname='{o["candidate"]}'),
              'legacyAcceptsConnections', (select datallowconn from pg_database where datname='{o["legacy"]}'),
              'legacySessions', (select count(*) from pg_stat_activity where datname='{o["legacy"]}'),
              'legacyPrepared', (select count(*) from pg_prepared_xacts where database='{o["legacy"]}'),
              'runtimeCurrent', exists(select from pg_roles where rolname='{o["runtime"]}' and rolcanlogin),
              'runtimePrivileged', exists(select from pg_roles where
                (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls
                  or rolname in ('pg_read_server_files','pg_write_server_files','pg_execute_server_program'))
                and pg_has_role('{o["runtime"]}',oid,'member')),
              'candidateOwner', (select pg_get_userbyid(datdba) from pg_database where datname='{o["candidate"]}'),
              'runtimeCanConnect', has_database_privilege('{o["runtime"]}','{o["candidate"]}','connect'),
              'runtimeCanCreate', has_database_privilege('{o["runtime"]}','{o["candidate"]}','create')
            );
        """))

    def require_identity(self):
        result = self.inspect()
        for name in ("cluster", "legacyOid", "candidateOid"):
            if self.options[name] != result[name]:
                raise Blocked("PostgreSQL cluster or database identity changed")
        if (
            not result["runtimeCurrent"] or result["runtimePrivileged"]
            or not result["runtimeCanConnect"] or result["runtimeCanCreate"]
            or result["candidateOwner"] != self.options["operator"]
        ):
            raise Blocked("candidate runtime PostgreSQL role is not isolated")
        return result

    def freeze_legacy(self):
        self.require_identity()
        self.query(f'alter database {identifier(self.options["legacy"])} allow_connections false;')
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
                create database {archive} with template {identifier(self.options["legacy"])}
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
              'vms', (select coalesce(json_agg(vm_id::text order by vm_id), '[]'::json)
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
