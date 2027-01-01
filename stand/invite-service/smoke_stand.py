"""Verify the React stand using independent browser contexts and a restartable loopback service."""
import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright
from server import Store

HERE = Path(__file__).resolve().parent
DIST = HERE.parent.parent / "app" / "dist-stand"


@contextmanager
def serve(origin, db, port):
    child = subprocess.Popen([sys.executable, "-B", str(HERE / "server.py"),
                              "--db", str(db), "--origin", origin, "serve",
                              "--port", str(port), "--dist", str(DIST)])
    try:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if child.poll() is not None:
                raise RuntimeError("Stand exited during startup")
            try:
                with urlopen(origin, timeout=0.25) as response:
                    if response.status == 200:
                        break
            except OSError:
                time.sleep(0.05)
        else:
            raise RuntimeError("Stand did not start")
        yield
    finally:
        child.terminate()
        child.wait(timeout=5)


def api(page, path, body=None, raw=None):
    token = page.evaluate("sessionStorage.getItem('stand.tab.session.v1')")
    options = {"headers": {"Authorization": f"Bearer {token}"}}
    if body is not None or raw is not None:
        options["headers"]["Origin"] = page.url.rstrip("/")
        options["headers"]["Content-Type"] = "image/jpeg" if raw is not None else "application/json"
        return page.request.post(path, data=raw if raw is not None else body, **options)
    return page.request.get(path, **options)


def visible_counters(page, current="2", upcoming="2"):
    counters = page.locator(".patient-card-counters:visible").first
    expect(counters.locator(".patient-hour-now b")).to_have_text(current)
    expect(counters.locator(".patient-hour-next b")).to_have_text(upcoming)


def enter(page, origin, code):
    page.goto(origin + "/#invite=" + code)
    expect(page.get_by_role("button", name="Начать работу")).to_be_visible()
    assert "#" not in page.url
    page.get_by_role("button", name="Начать работу").click()
    visible_counters(page)


def desktop_result(page, captures):
    page.locator(".desktop-patients-table tbody tr").first.press("Enter")
    page.get_by_role("button", name="Назначения", exact=True).click()
    grid_button = page.get_by_role("button", name="Сетка", exact=True)
    grid_button.click()
    grid = page.get_by_role("dialog", name="Сетка назначений")
    expect(grid).to_be_visible()
    box = grid.bounding_box()
    assert box and box["width"] >= 1400 and box["height"] >= 850
    if captures:
        page.screenshot(path=str(captures / "desktop-grid.png"))
    grid.locator(".hour-cell.current").filter(has_text=re.compile(r".")).first.click()
    page.get_by_role("button", name="Отметить выполнение", exact=True).click()
    page.get_by_role("button", name=re.compile("Выполнено"), exact=False).first.click()
    page.get_by_role("button", name="Сохранить", exact=True).click()
    expect(grid.locator(".hour-cell.current.done").first).to_be_visible()
    page.keyboard.press("Escape")
    expect(grid).to_be_hidden()
    expect(grid_button).to_be_focused()
    expect(page.locator(".desktop-patient-card h2")).to_have_text("Барс")


def counter_edges(page):
    endpoint = "**/api/stand/chains/stand-card-1"
    page.add_init_script("""(() => {
      if (!sessionStorage.getItem('smoke.delay')) return;
      sessionStorage.removeItem('smoke.delay');
      const request = fetch;
      window.fetch = async (path, options) => {
        if (typeof path === 'string' && path.includes('/api/stand/chains/')) {
          await new Promise(resolve => setTimeout(resolve, 1500));
        }
        return request(path, options);
      };
    })()""")
    page.evaluate("sessionStorage.setItem('smoke.delay', '1')")
    page.reload()
    visible_counters(page, current="Загрузка…", upcoming="Загрузка…")
    visible_counters(page)

    page.route(endpoint, lambda route: route.fulfill(status=503, json={"error": "fixture"}), times=1)
    page.reload()
    visible_counters(page, current="Ошибка", upcoming="Ошибка")
    page.get_by_role("button", name="Обновить список пациентов").click()
    visible_counters(page)

    page.route(endpoint, lambda route: route.fulfill(json=[]), times=1)
    page.reload()
    visible_counters(page, current="0", upcoming="0")

    def incomplete(route):
        response = route.fetch()
        chains = response.json()
        for chain in chains:
            for revision in chain["elements"]:
                revision["dates"]["periodicity"] = -1
                revision["specifics"]["periodicity"] = -1
        route.fulfill(response=response, json=chains)

    page.route(endpoint, incomplete, times=1)
    page.reload()
    visible_counters(page, current="—", upcoming="—")
    expect(page.locator(".stand-counters:visible").first.get_by_label("Данные неполные").first).to_be_visible()
    page.reload()
    visible_counters(page)

    before_boundary = datetime.now(timezone.utc).replace(hour=4, minute=30, second=0, microsecond=0)
    if before_boundary < datetime.now(timezone.utc):
        before_boundary += timedelta(days=1)
    page.clock.set_fixed_time(before_boundary)
    page.reload()
    visible_counters(page)
    page.clock.set_fixed_time(datetime.now(timezone.utc))
    page.reload()

    page.locator(".desktop-sidebar").get_by_label("Отделение", exact=True).select_option("demo-observation")
    expect(page.locator(".desktop-patients-table tbody tr")).to_have_count(1)
    expect(page.locator(".desktop-patients-table tbody tr")).to_contain_text("Луна")
    visible_counters(page)
    page.locator(".desktop-sidebar").get_by_label("Отделение", exact=True).select_option("demo-department")
    expect(page.locator(".desktop-patients-table tbody tr")).to_have_count(2)
    visible_counters(page)


def upload_photo(page):
    illustration = page.locator(".desktop-patient-card header img").first
    data = illustration.evaluate("""async image => {
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      canvas.getContext('2d').drawImage(image, 0, 0, 256, 256);
      return [...atob(canvas.toDataURL('image/jpeg').split(',')[1])].map(c => c.charCodeAt(0));
    }""")
    page.get_by_role("button", name="Фотографии", exact=True).click()
    page.get_by_role("button", name="Заменить фотографию", exact=True).click()
    dialog = page.locator(".patient-photo-dialog")
    dialog.locator('input[type="file"]').last.set_input_files(
        {"name": "stand-illustration.jpg", "mimeType": "image/jpeg", "buffer": bytes(data)})
    with page.expect_response(lambda response: response.url.endswith("/api/stand/photo/stand-patient-1")
                              and response.request.method == "POST") as upload:
        dialog.get_by_role("button", name=re.compile("Сохранить")).click()
    expect(dialog).to_be_hidden()
    response = upload.value
    assert response.ok, response.status
    return response.json().split(":")[1]


def shared_mutations(page, peer):
    ward = {"branchId": "demo-branch", "departmentId": "demo-department"}
    observation = {"branchId": "demo-branch", "departmentId": "demo-observation"}
    stamp = datetime.now(timezone.utc).isoformat()
    value = {"id": "test-inpatient", "name": "Учебная карта",
             "card": {"id": "test-card", "status": "ACTIVE", "treatment": {"start": stamp}}}
    assert api(page, "/api/stand/change/create-patient", {"location": ward, "value": value}).ok
    revision = {"id": "test-revision", "dates": {"start": stamp, "periodicity": 1}}
    chain = {"id": "test-chain", "name": "Контроль", "type": "MONITORING", "prescription": revision}
    assert api(page, "/api/stand/change/create-chain", {"card": "test-card", "value": chain}).ok
    assert api(peer, "/api/stand/chains/test-card").json()[0]["id"] == "test-chain"
    item = {"id": "test-item", "title": "Учебный ошейник", "status": "RECEIVED", "creationDate": stamp}
    assert api(page, "/api/stand/change/put-belonging", {"patient": "test-inpatient", "value": item}).ok
    assert api(peer, "/api/stand/belongings/test-inpatient").json()[0]["id"] == "test-item"
    assert api(page, "/api/stand/change/discharge", {"card": "test-card", "end": stamp, "finish": "DISCHARGED"}).ok
    archive = api(peer, "/api/stand/archive/demo-branch").json()
    assert any(entry["patient"]["id"] == "test-inpatient" and entry["finish"] == "DISCHARGED" for entry in archive)
    assert api(page, "/api/stand/change/move", {"patient": "stand-patient-2", "from": ward, "to": observation}).ok
    assert api(peer, "/api/stand/change/create-chain", {"card": "stand-card-2", "value": chain}).status == 403
    assert "Рэй" in [p["name"] for p in api(peer, "/api/stand/patients/demo-branch/demo-observation").json()]


def run(output, captures):
    requests = Counter()
    errors = []
    external = []
    with tempfile.TemporaryDirectory() as tmp, socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        origin = f"http://127.0.0.1:{port}"
        db = Path(tmp) / "stand.sqlite"
        store = Store(str(db))
        _, codes = store.rotate(3, hours=48)

        def watch(context, label):
            def guard(route):
                url = route.request.url
                if url.startswith((origin + "/", "data:", "blob:")):
                    route.continue_()
                else:
                    external.append(urlsplit(url).netloc)
                    route.abort()
            context.route("**/*", guard)
            context.on("response", lambda r: requests.update([
                (label, r.request.method, urlsplit(r.url).path, r.status)
            ]) if r.url.startswith(origin + "/") else None)
            page = context.new_page()
            page.on("pageerror", lambda err: errors.append(type(err).__name__ + ": " + str(err)))
            return page

        with sync_playwright() as pw, pw.chromium.launch() as chromium, pw.webkit.launch() as webkit:
            desk = chromium.new_context(viewport={"width": 1440, "height": 900}, service_workers="block", base_url=origin)
            mobile = webkit.new_context(**pw.devices["iPhone 13"], service_workers="block", base_url=origin)
            third_context = chromium.new_context(viewport={"width": 1366, "height": 768}, service_workers="block", base_url=origin)
            desktop = watch(desk, "chromium-desktop")
            iphone = watch(mobile, "webkit-iphone")
            third = watch(third_context, "chromium-independent")

            with serve(origin, db, port):
                desktop.goto(origin + "/")
                expect(desktop.get_by_text("Для входа откройте новое приглашение.")).to_be_visible()
                assert desktop.request.get("/api/stand/branches").status == 401
                assert desktop.request.get("/patients/stand-card-1").status == 404
                desktop.goto(origin + "/#invite=" + codes[0])
                expect(desktop.get_by_role("button", name="Начать работу")).to_be_visible()
                assert store.status()["invitations"][0]["state"] == "available"
                desktop.get_by_role("button", name="Начать работу").click()
                visible_counters(desktop)
                enter(iphone, origin, codes[1])
                enter(third, origin, codes[2])
                for label in ("chromium-desktop", "webkit-iphone", "chromium-independent"):
                    for card in ("stand-card-1", "stand-card-2"):
                        assert requests[(label, "GET", "/api/stand/chains/" + card, 200)] == 1
                if captures:
                    desktop.screenshot(path=str(captures / "desktop-patients.png"))
                    iphone.screenshot(path=str(captures / "iphone-patients.png"))
                for page in (desktop, iphone):
                    page.get_by_role("button", name="Настройки", exact=True).click()
                    expect(page.get_by_role("heading", name="Отделение", exact=True)).to_be_visible()
                    if captures:
                        filename = "desktop-settings.png" if page is desktop else "iphone-settings.png"
                        page.screenshot(path=str(captures / filename), full_page=page is iphone, scale="css")
                    page.get_by_role("button", name="Пациенты", exact=True).click()
                    visible_counters(page)
                desktop.locator(".desktop-collapse").click()
                expect(desktop.locator(".desktop-sidebar")).to_have_class(re.compile("is-collapsed"))
                assert desktop.locator(".desktop-sidebar").evaluate("el => el.scrollWidth <= el.clientWidth")
                if captures:
                    desktop.screenshot(path=str(captures / "desktop-collapsed.png"))
                desktop.locator(".desktop-collapse").click()
                desktop.get_by_role("button", name="Общая лента", exact=True).click()
                expect(desktop.get_by_text("Барс", exact=True).first).to_be_visible()
                desktop.get_by_role("button", name="Архив", exact=True).click()
                expect(desktop.get_by_text("Марта", exact=True).first).to_be_visible()
                desktop.get_by_role("button", name="Пациенты", exact=True).click()
                blocked = desk.new_page()
                blocked.goto(origin + "/#invite=" + codes[0])
                blocked.get_by_role("button", name="Начать работу").click()
                expect(blocked.get_by_text(re.compile("Приглашение уже использовано"))).to_be_visible()
                blocked.close()
                assert desk.cookies() and len(store.status()["sessions"]) == 3

                counter_edges(third)
                desktop_result(desktop, captures)
                iphone.reload()
                visible_counters(iphone, current="1")
                third.reload()
                visible_counters(third, current="1")
                photo = upload_photo(desktop)
                photo_file = api(desktop, "/api/stand/photo/" + photo).body()
                assert api(iphone, "/api/stand/photo/" + photo).body() == photo_file
                assert api(iphone, "/api/stand/photo/stand-patient-3", raw=photo_file).status == 403
                assert api(third, "/api/stand/photo/stand-patient-1", raw=b"not a jpeg").status == 415
                iphone.reload()
                expect(iphone.locator(".patient-tile").first.locator('img[src^="blob:"]')).to_be_visible()
                assert api(third, "/api/stand/archive/demo-branch").json()[0]["patient"]["name"] == "Марта"
                refused = api(third, "/api/stand/change/delete-patient", {
                    "location": {"branchId": "demo-branch", "departmentId": "demo-observation"},
                    "patient": "stand-patient-3",
                })
                assert refused.status == 403
                assert api(third, "/api/stand/patients/demo-branch/demo-observation").json()[0]["name"] == "Луна"

            with serve(origin, db, port):
                for page in (desktop, iphone, third):
                    page.reload()
                    visible_counters(page, current="1")
                    assert api(page, "/api/stand/photo/" + photo).body() == photo_file
                shared_mutations(desktop, third)
                fresh = mobile.new_page()
                fresh.goto(origin + "/")
                expect(fresh.get_by_text("Для входа откройте новое приглашение.")).to_be_visible()
                iphone.close()
                fresh.reload()
                expect(fresh.get_by_text("Для входа откройте новое приглашение.")).to_be_visible()
                desktop.locator(".desktop-logout").click()
                expect(desktop.get_by_text("Для входа откройте новое приглашение.")).to_be_visible()
                store.revoke()
                third.reload()
                expect(third.get_by_text(re.compile("Сессия истекла или была отозвана"))).to_be_visible()
                assert api(third, "/api/stand/photo/" + photo).status == 401
                _, (new_code,) = store.rotate(1, hours=48)
                enter(third, origin, new_code)
                assert api(third, "/api/stand/chains/test-card").status == 404
                assert api(third, "/api/stand/photo/" + photo).status == 404

    if output:
        output.write_text(json.dumps({
            "origin": "http://127.0.0.1:<ephemeral>",
            "responses": [{"client": label, "method": method, "path": re.sub(r"/photo/[a-f0-9]{32}$", "/photo/<id>", path),
                           "status": status, "count": n}
                          for (label, method, path, status), n in sorted(requests.items())],
            "external_hosts": sorted(set(external)), "page_errors": errors,
        }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    assert not external and not errors, (external, errors)
    print("PASS: Chromium desktop, WebKit iPhone profile, three sessions, counters, grid write, photo, rights, restart, logout, revoke")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--network", type=Path)
    parser.add_argument("--captures", type=Path)
    options = parser.parse_args()
    if options.captures:
        options.captures.mkdir(parents=True, exist_ok=True)
    run(options.network, options.captures)
