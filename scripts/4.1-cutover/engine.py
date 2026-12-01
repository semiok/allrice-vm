"""A8 cutover coordinator. It does not create or control a live release adapter."""

from __future__ import annotations

import dataclasses
import functools
import re
import time
import uuid

from storage import Blocked, GUEST_LAYOUT, LAYOUT, PRIVATE_BACKING, PRIVATE_TARGET, digest, equal


@dataclasses.dataclass(frozen=True)
class Plan:
    environment: str
    cutover_id: str
    old_generation: int
    new_generation: int
    mode: str
    retain_until: int | None = None
    control_digest: str | None = None

    def __post_init__(self):
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", self.environment):
            raise ValueError("invalid cutover environment")
        if str(uuid.UUID(self.cutover_id)) != self.cutover_id:
            raise ValueError("cutover identity must be a canonical UUID")
        if (
            type(self.old_generation) is not int or type(self.new_generation) is not int
            or not 0 < self.old_generation < self.new_generation < 2**63
        ):
            raise ValueError("new generation must advance the old generation")
        if self.control_digest is not None and not re.fullmatch(r"[0-9a-f]{64}", self.control_digest):
            raise ValueError("invalid control manifest digest")
        if self.mode not in ("archive", "clear"):
            raise ValueError("archive or clear must be explicitly selected")
        if self.mode == "archive":
            if type(self.retain_until) is not int or self.retain_until <= 0:
                raise ValueError("archive requires a retention deadline")
        elif self.retain_until is not None:
            raise ValueError("clear and archive retention are mutually exclusive")

    @property
    def spec(self):
        values = dataclasses.asdict(self)
        if self.control_digest is None:
            del values["control_digest"]
        return {"from": "4.0", "to": "4.1", **values}

    @property
    def key(self):
        return digest(self.spec)

    @property
    def old_name(self):
        return f"g{self.old_generation}"

    @property
    def new_name(self):
        return f"g{self.new_generation}-{self.cutover_id}"

    @property
    def disposition_path(self):
        return f"{'archive' if self.mode == 'archive' else 'clearing'}/{self.new_name}"

    @property
    def new_path(self):
        return f"generations/{self.new_name}"


STEPS = (
    "freeze", "drain", "survey", "approval", "retire-source", "dispose",
    "initialize", "verify", "activate", "complete",
)
JOURNAL = "cutover.json"


def old_open(plan):
    return {
        "state": "old-open", "environment": plan.environment,
        "generation": plan.old_generation, "writes": True, "dispatch": True,
    }


def frozen(plan, fence):
    return {
        "state": "frozen", "environment": plan.environment, "plan": plan.key,
        "generation": plan.old_generation, "fence": fence, "writes": False, "dispatch": False,
    }


def drained(plan, fence, writers_proof, schedules_proof):
    return {
        "plan": plan.key, "fence": fence, "generation": plan.old_generation,
        "writers": {"active": 0, "unknown": 0, "retired": True, "proof": writers_proof},
        "schedules": {"active": 0, "unknown": 0, "retired": True, "proof": schedules_proof},
    }


def verified(plan, fence, layout, retirement, disposition):
    def root(relative):
        item = layout["entries"][relative]
        return {
            "path": f"{plan.new_path}/{relative}",
            "device": item["device"], "inode": item["inode"],
        }

    return {
        "plan": plan.key, "fence": fence, "generation": plan.new_generation,
        "writerReady": True, "legacyRetirement": retirement,
        "newInventory": digest(layout), "disposition": disposition,
        "guestLayout": {
            guest: {"uid": 0, "gid": 0, "mode": LAYOUT[backing]}
            for guest, backing in GUEST_LAYOUT.items()
        },
        "catalogGenerations": {name: plan.new_generation for name in ("tasks", "sessions", "plans")},
        "mountRoots": [
            {**root("work"), "guestTarget": "/work"},
            {**root(PRIVATE_BACKING), "guestTarget": "/" + PRIVATE_TARGET},
        ],
        "discoveryRoots": [root("runtime/tasks"), root("runtime/sessions")],
        "schedulerRoots": [root("runtime/plans")],
    }


def opened(plan, fence, receipt):
    return {
        "state": "new-open", "environment": plan.environment, "plan": plan.key,
        "generation": plan.new_generation, "fence": fence,
        "writes": True, "dispatch": True, "activation": receipt,
    }


def fence_name(value):
    return isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", value)


def exclusive_storage(plan, locations):
    return {"plan": plan.key, "locations": locations, "exclusiveAcrossNamespaces": True}


def require_storage_namespace(plan, store, control, approved_locations):
    actual = store.locations()
    if not equal(actual, approved_locations):
        raise Blocked("a signed cutover location changed identity")
    if not equal(control.storage_namespace(plan, actual), exclusive_storage(plan, actual)):
        raise Blocked("exclusive cutover storage namespace is not proven")


def replace_expired_unstarted(plan, store, control, recorded, clock):
    if (
        recorded is None or equal(recorded.get("plan"), plan.spec)
        or recorded.get("next") != "freeze" or recorded.get("receipts") != {}
    ):
        return recorded
    previous = Plan(**{
        field.name: recorded["plan"].get(field.name) for field in dataclasses.fields(Plan)
    })
    if (
        previous.mode != "archive" or previous.retain_until > clock()
        or previous.cutover_id == plan.cutover_id
        or not equal(old_open(previous), old_open(plan))
        or not equal(control.read(), old_open(previous))
    ):
        return recorded
    if plan.mode == "archive" and plan.retain_until <= clock():
        raise Blocked("archive retention must end after the new freeze")
    audit_name = f"expired-unstarted-{previous.cutover_id}-{digest(recorded)}.json"
    earlier = store.read(audit_name)
    if earlier is None:
        store.write(audit_name, recorded)
    elif not equal(earlier, recorded):
        raise Blocked("unstarted cutover audit copy disagrees with the journal")
    return None


class Journal:
    def __init__(self, store, plan, recorded):
        self.store = store
        if recorded is None:
            self.state = {"plan": plan.spec, "next": "freeze", "receipts": {}, "events": []}
            self.save()
        else:
            self.state = recorded
            if not equal(self.state.get("plan"), plan.spec):
                raise Blocked("the journal belongs to another cutover or disposition")
            index = STEPS.index(self.state.get("next")) if self.state.get("next") in STEPS else -1
            if index < 0 or set(self.state["receipts"]) != set(STEPS[:index]):
                raise Blocked("cutover journal has an invalid checkpoint")

    def save(self):
        self.store.write(JOURNAL, self.state)

    def note(self, event, *, detail=None):
        self.state["events"].append({
            "seq": len(self.state["events"]) + 1, "step": self.state["next"],
            "event": event, **({"detail": detail} if detail is not None else {}),
        })
        self.save()

    def advance(self, receipt):
        step = self.state["next"]
        self.state["receipts"][step] = receipt
        self.state["events"].append({
            "seq": len(self.state["events"]) + 1, "step": step, "event": "confirmed",
        })
        self.state["next"] = STEPS[STEPS.index(step) + 1]
        self.save()


def run_cutover(plan, store, control, approval=None, *, inject=lambda _: None, clock=time.time):
    """Execute under a durable external fence and a local exclusive journal lock.

    Trusted control port:
      exclusive(plan) owns release and storage authority for this invocation.
      storage_namespace(plan, locations) proves all aliases and namespaces are
        covered by that ownership. Local mount inspection cannot provide this proof.
      read() observes the durable admission gate; errors never imply open.
      freeze(plan) idempotently closes both admissions for the original generation.
      drain(plan, fence) proves the exact legacy writer and schedules retired.
      verify_approval(token) authenticates a separate release decision.
      audit_new(plan, fence, inventory) independently reads retired storage and
        prepared owner, Guest and root evidence without writing to the final
        new generation. Readiness may use a disposable Guest rehearsal.
      open_once(plan, fence, inventory, activation) atomically rechecks the fence,
        retirement and actual empty-root readiness against the digest, then
        opens the new generation. First Host startup is separately admitted
        after that commit.

    The external fence must survive failed calls, lost processes and lock release.
    No production port is installed by this module.
    """
    with store.locked(), control.exclusive(plan):
        require_storage_namespace(plan, store, control, store.locations())
        recorded = store.read(JOURNAL)
        recorded = replace_expired_unstarted(plan, store, control, recorded, clock)
        if recorded is None and plan.mode == "archive" and plan.retain_until <= clock():
            raise Blocked("archive retention must end after the new freeze")
        journal = Journal(store, plan, recorded)
        try:
            return _resume(plan, store, control, journal, approval, inject, clock)
        except Exception as error:
            # Keep receipt messages operational. Adapter exceptions may contain
            # authority material, so only copy coordinator/storage refusals.
            reason = str(error) if isinstance(error, Blocked) else type(error).__name__
            journal.note("blocked", detail=reason)
            raise


def _resume(plan, store, control, journal, approval, inject, clock):
    receipts = journal.state["receipts"]

    def check_frozen():
        fence = receipts["freeze"]["fence"]
        if not equal(control.read(), frozen(plan, fence)):
            raise Blocked("the exact cutover admission fence is not closed")
        return fence

    @functools.cache
    def scope():
        return {
            "plan": plan.key, "release": plan.spec, "fence": receipts["freeze"]["fence"], "mode": plan.mode,
            "inventory": digest(receipts["survey"]), "root": receipts["survey"]["root"],
            "locations": receipts["survey"]["locations"],
            "destination": plan.disposition_path, "retainUntil": plan.retain_until,
        }

    def check_drained():
        fence = check_frozen()
        result = control.drain(plan, fence)
        check_frozen()
        if not equal(result, receipts["drain"]):
            raise Blocked("legacy retirement evidence changed under the fence")
        return fence

    def prior_intent(step):
        grant = next((
            event["detail"] for event in reversed(journal.state["events"])
            if event["step"] == step and event["event"] == "authorized"
        ), None)
        if not fence_name(grant):
            raise Blocked("observed disposition has no authorized " + step + " intent")
        return grant

    def authorized():
        check_frozen()
        if approval is None:
            return None
        grant = control.verify_approval(approval)
        check_frozen()
        if not isinstance(grant, dict) or set(grant) != {"id", "scope", "expiresAt"} or (
            not fence_name(grant["id"]) or not equal(grant["scope"], scope())
            or type(grant["expiresAt"]) is not int or grant["expiresAt"] <= clock()
        ):
            raise Blocked("approval does not match the frozen inventory and disposition")
        return grant

    def audit(fence):
        check_drained()
        disposition = store.verify_disposition(plan, receipts["survey"])
        layout = store.verify_empty_generation(plan, marker())
        if not equal(receipts["initialize"], layout):
            raise Blocked("prepared generation changed after initialization")
        expected = verified(plan, fence, layout, receipts["drain"], disposition)
        observed = control.audit_new(plan, fence, receipts["survey"])
        if plan.control_digest is not None:
            evidence = observed.get("controlEvidence")
            if not isinstance(evidence, str) or not re.fullmatch(r"[a-f0-9]{64}", evidence):
                raise Blocked("real candidate activation evidence is missing")
            expected["controlEvidence"] = evidence
        if not equal(observed, expected):
            raise Blocked("new writer or storage roots could not be sealed")
        if not equal(store.verify_empty_generation(plan, marker()), layout):
            raise Blocked("prepared generation changed during the readiness audit")
        check_frozen()
        return expected

    def marker():
        return {"plan": plan.key, "generation": plan.new_generation, "fence": receipts["freeze"]["fence"]}

    while True:
        step = journal.state["next"]
        observed = control.read()
        if "survey" in receipts:
            require_storage_namespace(plan, store, control, receipts["survey"]["locations"])
        if step in ("activate", "complete"):
            activation = digest(receipts["verify"])
            terminal = opened(plan, receipts["freeze"]["fence"], activation)
            if equal(observed, terminal):
                store.verify_opened_generation(plan, marker(), receipts["initialize"]["root"])
                if step == "activate":
                    journal.advance(terminal)
                return {"status": "complete", "receipt": terminal}
            if step == "complete":
                raise Blocked("completed journal disagrees with the authoritative admission gate")

        journal.note("intent")
        if step == "freeze":
            if equal(observed, old_open(plan)):
                if plan.mode == "archive" and plan.retain_until <= clock():
                    raise Blocked("archive retention must end after the new freeze")
                control.freeze(plan)
            candidate = control.read()
            fence = candidate.get("fence") if isinstance(candidate, dict) else None
            if not fence_name(fence) or not equal(candidate, frozen(plan, fence)):
                raise Blocked("legacy writes and dispatch are not proven frozen")
            inject("after-freeze")
            result = candidate
        elif step == "drain":
            fence = check_frozen()
            result = control.drain(plan, fence)
            if not isinstance(result, dict):
                raise Blocked("legacy writers or schedule executions are not proven retired")
            proofs = [
                result[lane].get("proof") if isinstance(result.get(lane), dict) else None
                for lane in ("writers", "schedules")
            ]
            if not all(isinstance(proof, str) and re.fullmatch(r"[0-9a-f]{64}", proof)
                       for proof in proofs) or not equal(result, drained(plan, fence, *proofs)):
                raise Blocked("legacy writers or schedule executions are not proven retired")
            check_frozen()
            inject("after-drain")
        elif step == "survey":
            check_drained()
            result = store.survey(plan)
            check_frozen()
        elif step == "approval":
            result = authorized()
            if result is None:
                journal.note("awaiting-approval")
                return {"status": "awaiting-approval", "scope": scope()}
        elif step == "retire-source" and store.is_retired(plan):
            check_drained()
            recorded = prior_intent(step)
            result = {**store.stage(plan, receipts["survey"], None, inject), "approval": recorded}
        elif step == "dispose" and (plan.mode == "archive" or store.is_cleared(plan)):
            check_drained()
            grant = (
                receipts["retire-source"]["approval"]
                if plan.mode == "archive" or not receipts["survey"]["entries"]
                else prior_intent(step)
            )
            result = {
                **store.verify_disposition(plan, receipts["survey"]),
                "approval": grant,
            }
        elif step in ("retire-source", "dispose"):
            check_drained()
            store.require_unallocated_generation(plan)
            grant = authorized()
            if grant is None:
                journal.note("awaiting-approval")
                return {"status": "awaiting-approval", "scope": scope()}
            def check_disposition():
                check_drained()
                store.require_unallocated_generation(plan)
                require_storage_namespace(plan, store, control, receipts["survey"]["locations"])
                if not equal(authorized(), grant):
                    raise Blocked("disposition approval changed during the operation")

            if step == "retire-source":
                def commit_retirement():
                    check_disposition()
                    journal.note("authorized", detail=grant["id"])
                    check_disposition()

                result = store.stage(plan, receipts["survey"], commit_retirement, inject)
            else:
                journal.note("authorized", detail=grant["id"])
                result = store.dispose(plan, receipts["survey"], check_disposition, inject)
            result = {**result, "approval": grant["id"]}
        elif step == "initialize":
            check_frozen()
            store.verify_disposition(plan, receipts["survey"])
            result = store.initialize(plan, marker(), check_frozen, inject)
        elif step == "verify":
            result = audit(check_frozen())
            inject("after-verify")
        elif step == "activate":
            fence = check_frozen()
            verification = audit(fence)
            if not equal(verification, receipts["verify"]):
                raise Blocked("prepared readiness changed before activation")
            inject("before-open")
            control.open_once(plan, fence, receipts["survey"], activation)
            inject("after-open")
            if not equal(control.read(), terminal):
                raise Blocked("new admission commit is not confirmed")
            store.verify_opened_generation(plan, marker(), receipts["initialize"]["root"])
            result = terminal
        journal.advance(result)
