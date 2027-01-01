"""Synthetic state keyed by invitation generation. This module has no network client."""
from datetime import datetime, timedelta, timezone
import json
import re
import uuid

WARD = {"branchId": "demo-branch", "departmentId": "demo-department"}
OBSERVATION = {"branchId": "demo-branch", "departmentId": "demo-observation"}
BRANCHES = [{"id": WARD["branchId"], "name": "Учебная клиника", "workShiftStart": "08:00",
             "departments": [{"id": WARD["departmentId"], "name": "Стационар"},
                             {"id": OBSERVATION["departmentId"], "name": "Наблюдение"}]}]
MAX_PHOTO = 8 * 1024 * 1024
SCHEMA = """
CREATE TABLE IF NOT EXISTS stand_state(
 gen INTEGER PRIMARY KEY REFERENCES generations(id), data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stand_photos(
 gen INTEGER NOT NULL REFERENCES generations(id), id TEXT NOT NULL,
 content BLOB NOT NULL, PRIMARY KEY(gen,id));
"""


class StandError(Exception):
    def __init__(self, status):
        self.status = status


def instant(value):
    try:
        at = datetime.fromisoformat(value)
        if at.tzinfo is not None:
            return at.astimezone(timezone.utc)
    except (ValueError, TypeError, OverflowError):
        pass
    raise StandError(400)


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", value):
        raise StandError(400)
    return value


def fixture(now, expires):
    moscow = timezone(timedelta(hours=3))
    local = datetime.fromtimestamp(now, moscow)
    start = local.replace(hour=8, minute=0, second=0, microsecond=0)
    if start > local:
        start -= timedelta(days=1)
    end = max(start + timedelta(days=1), datetime.fromtimestamp(expires, moscow) + timedelta(hours=2))

    def row(number, name, species, location, archived=False):
        card = f"stand-card-{number}"
        admission = start - timedelta(days=3) if archived else start
        finish = admission + timedelta(days=1) if archived else end
        patient = {
            "id": f"stand-patient-{number}", "name": name, "species": species,
            "severity": "SATISFACTORY", "photo": "demo-illustration",
            "owner": {"surname": "Учебный", "name": "Владелец"},
            "card": {"id": card, "status": "ARCHIVED" if archived else "ACTIVE",
                     "hospital": "ROUND_THE_CLOCK", "diagnoses": ["Учебная запись"],
                     "treatment": {"start": admission.isoformat(),
                                   "sheets": [
                                       {"id": f"{card}-sheet-{i}", "start": (admission + timedelta(days=i)).isoformat(),
                                        "end": (admission + timedelta(days=i+1)).isoformat(), "locked": archived}
                                       for i in range((finish - admission + timedelta(days=1, microseconds=-1)).days)
                                   ]}}}
        if archived:
            patient["card"]["treatment"]["end"] = finish.isoformat()
        chains = [
            {"id": f"{card}-chain-{i}", "name": title, "type": category,
             "elements": [{"id": f"{card}-revision-{i}", "color": color,
                           "dates": {"start": admission.isoformat(), "periodicity": 1},
                           "endDate": finish.isoformat(), "specifics": {"periodicity": 1},
                           "instruction": "Учебное назначение", "results": []}]}
            for i, (title, category, color) in enumerate((
                ("Контроль состояния", "MONITORING", "#d1b47e"),
                ("Учебный осмотр", "PROCEDURE", "#a2c17c"),
            ))
        ]
        return {"patient": patient, "location": location, "arrival": location,
                "chains": chains, "belongings": [], "finish": "DISCHARGED" if archived else ""}

    rows = [row(1, "Барс", "Кошка", WARD), row(2, "Рэй", "Собака", WARD),
            row(3, "Луна", "Кошка", OBSERVATION), row(4, "Марта", "Собака", WARD, True)]
    return {entry["patient"]["card"]["id"]: entry for entry in rows}


def state(db, generation, now, expires):
    row = db.execute("SELECT data FROM stand_state WHERE gen=?", (generation,)).fetchone()
    return json.loads(row[0]) if row else fixture(now, expires)


def by_patient(rows, patient_id):
    entry = next((row for row in rows.values() if row["patient"]["id"] == patient_id), None)
    if entry is None:
        raise StandError(404)
    return entry


def locate(rows, key):
    if key not in rows:
        raise StandError(404)
    return rows[key]


def writable(entry):
    if entry["location"] != WARD or entry["patient"]["card"]["status"] != "ACTIVE":
        raise StandError(403)


def named(items, key):
    return locate({item["id"]: item for item in items}, key)


def read(rows, resource, args):
    if resource == "branches" and not args:
        return BRANCHES
    if resource == "patients" and len(args) == 2:
        return [r["patient"] for r in rows.values()
                if (r["location"]["branchId"], r["location"]["departmentId"]) == tuple(args) and not r["finish"]]
    if resource == "chains" and len(args) == 1:
        return locate(rows, args[0])["chains"]
    if resource == "patient" and len(args) == 2:
        entry = by_patient(rows, args[1])
        if entry["location"]["branchId"] != args[0]:
            raise StandError(404)
        return entry["patient"]
    if resource == "belongings" and len(args) == 1:
        return by_patient(rows, args[0])["belongings"]
    if resource == "archive" and len(args) == 1:
        return [r for r in rows.values() if r["finish"] and r["location"]["branchId"] == args[0]]
    raise StandError(404)


def result(entry, action, data):
    revisions = [revision for chain in entry["chains"] for revision in chain["elements"]
                 if revision["id"] == data["revision"]]
    if len(revisions) != 1:
        raise StandError(404 if not revisions else 409)
    revision = revisions[0]
    results = revision["results"]
    if action == "remove-result":
        results.remove(named(results, data["id"]))
        return
    value = data["value"]
    hour = instant(value["hour"])
    if (hour < instant(revision["dates"]["start"]) or
            (revision.get("endDate") and hour >= instant(revision["endDate"])) or
            value["status"] not in ("EXECUTED", "NOT_EXECUTED") or
            not isinstance(value["comment"], str)):
        raise StandError(409)
    identifier(value["id"])
    instant(value["creationDate"])
    if any(instant(row["hour"]) == hour and row["id"] != value["id"] for row in results):
        raise StandError(409)
    existing = next((row for row in results if row["id"] == value["id"]), None)
    if existing is not None and instant(existing["hour"]) != hour:
        raise StandError(409)
    payload = {key: value[key] for key in ("id", "status", "comment", "hour", "creationDate")}
    payload.update({key: value[key] for key in ("reason", "color") if key in value})
    if existing is not None:
        existing.update(payload)
        for key in ("reason", "color"):
            if key not in payload:
                existing.pop(key, None)
    else:
        results.append(payload)


def prescription(entry, action, data):
    chains = entry["chains"]
    if action == "create-chain":
        value = data["value"]
        identifier(value["id"])
        if any(chain["id"] == value["id"] for chain in chains):
            raise StandError(409)
        chain = {key: value[key] for key in ("id", "name", "type")}
        chain["elements"] = []
        chains.append(chain)
        revision = value["prescription"]
    else:
        chain = named(chains, data["chain"])
        if action == "delete-chain":
            chains.remove(chain)
            return
        if action in ("end-revision", "delete-revision"):
            old = named(chain["elements"], data["revision"])
            if action == "delete-revision":
                chain["elements"].remove(old)
            else:
                instant(data["end"])
                old["endDate"] = data["end"]
            return
        revision = data["value"]
    identifier(revision["id"])
    if any(item["id"] == revision["id"] for item in chain["elements"]):
        raise StandError(409)
    instant(revision["dates"]["start"])
    if revision.get("endDate"):
        instant(revision["endDate"])
    chain["elements"].append({**revision, "results": []})


def mutate(rows, action, data):
    if action == "create-patient":
        if data["location"] != WARD:
            raise StandError(403)
        patient = data["value"]
        card = patient["card"]
        identifier(patient["id"])
        identifier(card["id"])
        if (card["id"] in rows or card["status"] != "ACTIVE" or
                any(row["patient"]["id"] == patient["id"] for row in rows.values())):
            raise StandError(409)
        patient.pop("photo", None)
        rows[card["id"]] = {"patient": patient, "location": WARD, "arrival": WARD,
                            "chains": [], "belongings": [], "finish": ""}
        return

    if action in ("put-belonging", "change-belonging", "delete-belonging", "move", "delete-patient"):
        entry = by_patient(rows, data["patient"])
    else:
        entry = locate(rows, data["card"])
    writable(entry)
    if action in ("put-result", "remove-result"):
        result(entry, action, data)
    elif action in ("create-chain", "add-revision", "end-revision", "delete-revision", "delete-chain"):
        prescription(entry, action, data)
    elif action == "move":
        if data["from"] != entry["location"]:
            raise StandError(409)
        if data["to"] != OBSERVATION:
            raise StandError(400)
        entry["location"] = OBSERVATION
    elif action == "discharge":
        instant(data["end"])
        if data["finish"] not in ("DISCHARGED", "INTERRUPTED_BY_OWNER", "DIED",
                                  "TRANSFERRED_TO_DAY_HOSPITAL", "TRANSFERRED_TO_ROUND_THE_CLOCK_HOSPITAL"):
            raise StandError(400)
        card = entry["patient"]["card"]
        card["treatment"]["end"] = data["end"]
        card["status"] = "ARCHIVED"
        entry["finish"] = data["finish"]
    elif action == "delete-patient":
        if data["location"] != entry["location"]:
            raise StandError(409)
        del rows[entry["patient"]["card"]["id"]]
    elif action == "put-belonging":
        value = data["value"]
        identifier(value["id"])
        entry["belongings"] = [old for old in entry["belongings"] if old["id"] != value["id"]] + [value]
    elif action in ("change-belonging", "delete-belonging"):
        item = named(entry["belongings"], data["id"])
        if action == "delete-belonging":
            entry["belongings"].remove(item)
        else:
            item["status"] = data["status"]
            if "date" in data:
                item["returnDate"] = data["date"]
            else:
                item.pop("returnDate", None)
    else:
        raise StandError(404)


def store_photo(db, generation, rows, patient, jpeg):
    entry = by_patient(rows, patient)
    writable(entry)
    if len(jpeg) < 4 or not jpeg.startswith(b"\xff\xd8") or not jpeg.endswith(b"\xff\xd9"):
        raise StandError(415)
    photo_id = uuid.uuid4().hex
    db.execute("INSERT INTO stand_photos VALUES(?,?,?)", (generation, photo_id, jpeg))
    previous = entry["patient"].get("photo", "")
    if previous.startswith("stand-photo:"):
        db.execute("DELETE FROM stand_photos WHERE gen=? AND id=?", (generation, previous[12:]))
    entry["patient"]["photo"] = "stand-photo:" + photo_id
    return entry["patient"]["photo"]
