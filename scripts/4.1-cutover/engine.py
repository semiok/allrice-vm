"""A8 cutover coordinator. It does not create or control a live release adapter."""

from __future__ import annotations

import dataclasses
import re
import time
import uuid

from storage import Blocked, PRIVATE_BACKING, PRIVATE_TARGET, digest, equal


@dataclasses.dataclass(frozen=True)
class Plan:
    environment: str
    cutover_id: str
    old_generation: int
    new_generation: int
    mode: str
    retain_until: int | None = None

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
        if self.mode not in ("archive", "clear"):
            raise ValueError("archive or clear must be explicitly selected")
        if self.mode == "archive":
            if type(self.retain_until) is not int or self.retain_until <= 0:
                raise ValueError("archive requires a retention deadline")
        elif self.retain_until is not None:
            raise ValueError("clear and archive retention are mutually exclusive")

    @property
    def spec(self):
        return {"from": "4.0", "to": "4.1", **dataclasses.asdict(self)}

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


def verified(plan, fence, layout):
    def root(relative):
        item = layout["entries"][relative]
        return {
            "path": f"{plan.new_path}/{relative}",
            "device": item["device"], "inode": item["inode"],
        }

    return {
        "plan": plan.key, "fence": fence, "generation": plan.new_generation,
        "writerReady": True, "oldWriterRetired": True, "oldScheduleRetired": True,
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


class Journal:
    def __init__(self, store, plan):
        self.store = store
        recorded = store.read(JOURNAL)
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
      read() observes the durable admission gate; errors never imply open.
      freeze(plan) idempotently closes both admissions for the original generation.
      drain(plan, fence) proves the exact legacy writer and schedules retired.
      verify_approval(token) authenticates a separate release decision.
      audit_new(plan, fence, expected) reads actual prepared owner and root sets.
      open_once(plan, fence, activation) atomically commits the verified generation.

    The external fence must survive failed calls, lost processes and lock release.
    No production port is installed by this module.
    """
    with store.locked(), control.exclusive(plan):
        journal = Journal(store, plan)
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

    def scope():
        return {
            "plan": plan.key, "fence": receipts["freeze"]["fence"], "mode": plan.mode,
            "inventory": digest(receipts["survey"]), "root": receipts["survey"]["root"],
            "destination": plan.disposition_path, "retainUntil": plan.retain_until,
        }

    def check_drained():
        fence = check_frozen()
        result = control.drain(plan, fence)
        check_frozen()
        if not equal(result, receipts["drain"]):
            raise Blocked("legacy retirement evidence changed under the fence")
        return fence

    def authorized():
        check_frozen()
        if approval is None:
            return None
        grant = control.verify_approval(approval)
        if not isinstance(grant, dict) or set(grant) != {"id", "scope", "expiresAt"} or (
            not fence_name(grant["id"]) or not equal(grant["scope"], scope())
            or type(grant["expiresAt"]) is not int or grant["expiresAt"] <= clock()
        ):
            raise Blocked("approval does not match the frozen inventory and disposition")
        if plan.mode == "archive" and plan.retain_until <= clock():
            raise Blocked("approved archive retention deadline has elapsed")
        return grant

    def audit(fence):
        check_drained()
        store.verify_disposition(plan, receipts["survey"])
        layout = store.verify_new(plan, marker())
        if not equal(receipts["initialize"], layout):
            raise Blocked("prepared generation changed after initialization")
        expected = verified(plan, fence, layout)
        if not equal(control.audit_new(plan, fence, expected), expected):
            raise Blocked("new writer or storage roots could not be sealed")
        check_frozen()
        return expected

    def marker():
        return {"plan": plan.key, "generation": plan.new_generation, "fence": receipts["freeze"]["fence"]}

    while True:
        step = journal.state["next"]
        observed = control.read()
        if step in ("activate", "complete"):
            activation = digest(receipts["verify"])
            terminal = opened(plan, receipts["freeze"]["fence"], activation)
            if equal(observed, terminal):
                if step == "activate":
                    journal.advance(terminal)
                return {"status": "complete", "receipt": terminal}
            if step == "complete":
                raise Blocked("completed journal disagrees with the authoritative admission gate")

        journal.note("intent")
        if step == "freeze":
            if equal(observed, old_open(plan)):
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
        elif step in ("retire-source", "dispose"):
            check_drained()
            grant = authorized()
            if grant is None:
                journal.note("awaiting-approval")
                return {"status": "awaiting-approval", "scope": scope()}
            journal.note("authorized", detail=grant["id"])
            def check_disposition():
                if not equal(authorized(), grant):
                    raise Blocked("disposition approval changed during the operation")

            storage_step = store.stage if step == "retire-source" else store.dispose
            result = storage_step(plan, receipts["survey"], check_disposition, inject)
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
            control.open_once(plan, fence, activation)
            inject("after-open")
            if not equal(control.read(), terminal):
                raise Blocked("new admission commit is not confirmed")
            result = terminal
        journal.advance(result)
