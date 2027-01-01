"""Browser acceptance on an ephemeral loopback port. No external traffic or credentials."""
import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
import re
import threading
import time
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from server import LocalServer, data

WARD = "/fixtures/patients/demo-branch/demo-department"
FIRST = "/fixtures/chains/stand-card-1"
SECOND = "/fixtures/chains/stand-card-2"
CLOCK = datetime.now(timezone.utc).replace(minute=10, second=0, microsecond=0)
if CLOCK.hour == 4:  # Leave a next hour in the same sheet for the feed assertions.
    CLOCK += timedelta(hours=1)


def button(page, title):
    return page.get_by_role("button", name=title, exact=True)


def counters(page, now="2", following="2", index=0):
    pair = page.locator(".patient-card-counters:visible").nth(index)
    expect(pair.locator(".patient-hour-now b")).to_have_text(now)
    expect(pair.locator(".patient-hour-next b")).to_have_text(following)


def no_overflow(page):
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")


def check_settings(page, desktop, capture):
    button(page, "Настройки").click()
    panel = page.locator(".compact-settings")
    headings = ["Отделение", "Подключение", "Отметки выполнения", "Обновление"]
    expect(panel.locator("h2")).to_have_text(headings + (["Оформление на компьютере"] if desktop else []))
    expect(panel).not_to_contain_text(re.compile("GET|CORS|Диагностика|проверка правил"))
    expect(panel).to_contain_text("Данные обновлены в")
    no_overflow(page)
    for label in panel.locator("label.checkbox").all():
        assert label.bounding_box()["height"] >= 44
    if capture:
        page.screenshot(path=capture / ("desktop-settings.png" if desktop else "iphone-settings.png"),
                        full_page=True, scale="css")
    editing = panel.get_by_label("Разрешить редактирование")
    minute = panel.get_by_label("Автообновление каждые 60 секунд")
    expect(editing).to_be_checked()
    expect(minute).not_to_be_checked()
    minute.check()
    editing.uncheck()
    if desktop:
        theme = panel.get_by_label("Тема интерфейса")
        theme.select_option("light")
        expect(page.locator(".app")).to_have_attribute("data-desktop-theme", "light")
        theme.select_option("dark")
    selector = panel.get_by_label("Отделение", exact=True)
    selector.select_option("demo-observation")
    expect(editing).to_be_disabled()
    expect(minute).to_be_checked()
    expect(panel).to_contain_text("только просмотр")
    selector.select_option("demo-department")
    expect(editing).to_be_enabled()
    expect(editing).not_to_be_checked()
    minute.uncheck()
    button(page, "Пациенты").click()
    expect(button(page, "+ Пациент" if desktop else "Добавить пациента")).to_be_disabled()
    page.reload()
    counters(page)
    button(page, "Настройки").click()
    expect(editing).not_to_be_checked()
    editing.check()
    button(page, "Пациенты").click()
    counters(page)


def feeds_and_grid(page, desktop):
    button(page, "Общая лента").click()
    counts = page.locator(".compact-feed-patient-count")
    expect(counts).to_have_text(["2", "2"])
    page.locator(".ward-next").click()
    expect(counts).to_have_text(["2", "2"])
    page.locator(".ward-now").click()
    page.locator(".compact-feed-patient-toggle").first.click()
    expect(page.locator(".work-item")).to_have_count(2)
    expect(page.locator(".work-item").first).to_contain_text("Контроль состояния")
    page.locator(".ward-days > summary").click()
    source = page.get_by_label("Источник интервала")
    source.select_option("shift")
    expect(source).to_have_value("shift")
    source.select_option("auto")
    page.keyboard.press("Escape")
    button(page, "Карта · Барс").click()
    if desktop:
        expect(page.locator(".desktop-patient-card h2")).to_have_text("Барс")
        button(page, "Назначения").click()
    expect(page.locator(".work-item")).to_have_count(2)
    expect(page.locator(".work-count")).to_have_text("2")
    page.locator(".ward-next").click()
    expect(page.locator(".work-item")).to_have_count(2)
    page.locator(".ward-now").click()
    button(page, "Сетка").click()
    grid = page.locator(".grid-frame:visible")
    expect(grid.locator(".hour-cell.current")).to_have_count(2)
    expect(grid.locator(".hour-cell.current + .hour-cell")).to_have_count(2)
    no_overflow(page)
    if desktop:
        dialog = page.get_by_role("dialog", name="Сетка назначений")
        expect(dialog).to_be_visible()
        assert dialog.bounding_box()["width"] >= 1400
        dialog.locator(".ward-days > summary").click()
        expect(dialog.get_by_label("Источник интервала")).to_be_visible()
        page.keyboard.press("Escape")
        expect(dialog.get_by_label("Источник интервала")).to_be_hidden()
        expect(dialog).to_be_visible()
        page.keyboard.press("Escape")
        expect(dialog).to_be_hidden()
    else:
        button(page, "Лента").click()
        page.get_by_text("‹ Пациенты", exact=True).click()
    button(page, "Архив").click()
    search = page.get_by_label("Поиск в архиве")
    search.fill("Марта")
    button(page, "Найти").click()
    page.get_by_text("Марта", exact=True).first.click()
    archive = page.locator(".archive-card")
    expect(archive).not_to_contain_text("Время без подтверждённого")
    button(archive, "Назначения").click()
    expect(archive).to_contain_text("Контроль состояния")
    button(archive, "Сетка").click()
    expect(archive.locator(".grid-row")).to_have_count(2)
    button(page, "Пациенты").click()
    counters(page)


def edge_cases(page):
    # All overrides here are confined to the synthetic ward on the test process.
    endpoint = "**" + FIRST
    delayed = []
    page.route(endpoint, lambda route: delayed.append(route), times=1)
    page.goto("/demo/")
    counters(page, "Загрузка…", "Загрузка…")
    counters(page, index=1)
    assert len(delayed) == 1
    delayed.pop().continue_()
    counters(page)
    page.route(endpoint, lambda r: r.fulfill(status=503, json={}), times=1)
    page.reload()
    counters(page, "Ошибка", "Ошибка")
    button(page, "Обновить список пациентов").click()
    counters(page)
    page.route(endpoint, lambda r: r.fulfill(json=[]), times=1)
    page.reload()
    counters(page, "0", "0")

    def incomplete(route):
        response = route.fetch()
        items = response.json()
        for item in items:
            for version in item["elements"]:
                version["dates"]["periodicity"] = version["specifics"]["periodicity"] = -1
        route.fulfill(response=response, json=items)
    page.route(endpoint, incomplete, times=1)
    page.reload()
    counters(page, "—", "—")
    expect(page.get_by_label("Данные неполные").first).to_be_visible()
    page.route(endpoint, lambda route: delayed.append(route), times=1)
    page.reload()
    counters(page, "Загрузка…", "Загрузка…")
    counters(page, index=1)
    selector = page.locator(".desktop-sidebar").get_by_label("Отделение", exact=True)
    selector.select_option("demo-observation")
    counters(page)
    delayed.pop().continue_()
    expect(page.locator(".desktop-patients-table tbody tr")).to_have_count(1)
    expect(page.locator(".desktop-patients-table")).to_contain_text("Луна")
    selector.select_option("demo-department")
    counters(page)
    boundary = CLOCK.replace(hour=4, minute=30) + timedelta(days=1)
    page.clock.set_fixed_time(boundary)
    page.reload()
    counters(page)
    page.clock.set_fixed_time(CLOCK)
    page.reload()
    counters(page)


def changes(page, mobile):
    page.locator(".desktop-patients-table tbody tr").first.press("Enter")
    button(page, "Назначения").click()
    button(page, "Сетка").click()
    grid = page.get_by_role("dialog", name="Сетка назначений")
    grid.locator(".hour-cell.current").first.click()
    button(page, "Отметить выполнение").click()
    page.get_by_role("button", name=re.compile("Выполнено")).first.click()
    with page.expect_response("**/fixtures/change/put-result") as sent:
        button(page, "Сохранить").click()
    assert sent.value.ok
    expect(grid.locator(".hour-cell.current.done")).to_have_count(1)
    page.keyboard.press("Escape")
    expect(grid).to_be_hidden()
    button(page, "История").click()
    expect(page.locator(".work-history .work-item")).to_have_count(1)
    mobile.reload()
    counters(mobile, "1")
    button(mobile, "Общая лента").click()
    expect(mobile.locator(".compact-feed-patient-count")).to_have_text(["1", "2"])
    # The only image used is the built-in synthetic illustration.
    image = page.locator(".desktop-patient-card header img").first
    jpeg = image.evaluate("""async el => {
      await el.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      canvas.getContext('2d').drawImage(el, 0, 0, 256, 256);
      return [...atob(canvas.toDataURL('image/jpeg').split(',')[1])].map(c => c.charCodeAt(0));
    }""")
    button(page, "Фотографии").click()
    button(page, "Заменить фотографию").click()
    dialog = page.locator(".patient-photo-dialog")
    dialog.locator('input[type="file"]').last.set_input_files(
        {"name": "illustration.jpg", "mimeType": "image/jpeg", "buffer": bytes(jpeg)})
    with page.expect_response("**/fixtures/photo/stand-patient-1") as sent:
        dialog.get_by_role("button", name=re.compile("Сохранить")).click()
    assert sent.value.ok
    expect(dialog).to_be_hidden()
    expect(page.locator('.desktop-photo-frame img[src^="blob:"]')).to_be_visible()
    mobile.reload()
    expect(mobile.locator('.patient-tile img[src^="blob:"]')).to_be_visible()
    button(page, "Общее").click()
    page.get_by_text("Действия с пациентом", exact=True).click()
    button(page, "Перевести в другое отделение").click()
    page.get_by_label("Филиал назначения").select_option("demo-branch")
    page.get_by_label("Отделение назначения").select_option("demo-observation")
    button(page, "Далее").click()
    with page.expect_response("**/fixtures/change/move") as sent:
        button(page, "Подтвердить перевод").click()
    assert sent.value.ok
    expect(page.locator(".transfer-dialog")).to_be_hidden()
    expect(page.locator(".desktop-sidebar").get_by_label("Отделение", exact=True)).to_have_value("demo-observation")
    expect(page.locator(".desktop-patient-card h2")).to_have_text("Барс")
    expect(page.locator(".test3-read-only").first).to_be_visible()
    expect(button(page, "+ Пациент")).to_be_disabled()
    button(page, "Назначения").click()
    button(page, "Сетка").click()
    expect(grid.locator(".hour-cell.current.done")).to_have_count(1)
    page.keyboard.press("Escape")
    mobile.reload()
    expect(mobile.locator(".patient-tile")).to_have_count(1)
    expect(mobile.locator(".patient-tile")).to_contain_text("Рэй")
    button(page, "Настройки").click()
    expect(page.get_by_label("Разрешить редактирование")).to_be_disabled()
    button(page, "Выйти").click()
    expect(page.locator(".local-status")).to_be_visible()


def test_connection(page, origin, seen):
    """Simulate the documented API contract *only in this disposable browser*."""
    rows = data.fixture(int(time.time()), int(time.time()) + 86400)
    branch = dict(data.BRANCHES[0], name="ИВЦ Запад", timeZone="Europe/Moscow",
                  departments=[{"id": "demo-department", "name": "Хирургический стационар"}])
    status = 401
    calls = Counter()

    def api(route):
        req = route.request
        path = urlsplit(req.url).path
        headers = {"Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "authorization,content-type",
                   "Access-Control-Allow-Methods": "GET,OPTIONS"}
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=headers)
        assert req.method == "GET" and req.headers.get("authorization") == "Bearer local-login-fixture"
        calls[path] += 1
        if path == "/api/branches":
            if status == 0:
                return route.abort()
            return route.fulfill(status=status, headers=headers, json=[branch] if status == 200 else {})
        if path == "/api/branches/demo-branch/departments/demo-department/patients":
            value = data.read(rows, "patients", ["demo-branch", "demo-department"])
        elif path.endswith("/prescription-chains"):
            value = data.read(rows, "chains", [path.split("/")[-2]])
        else:
            raise AssertionError("Unexpected test endpoint " + path)
        route.fulfill(headers=headers, json=value)

    page.route("https://backend.clevervet.tech/api/**", api)
    page.goto("/")
    expect(page.locator(".local-status")).to_be_visible()
    expect(page.locator("form, #jwt, input[type=password]")).to_have_count(0)
    page.get_by_text("Восстановить доступ", exact=True).click()
    expect(page.locator(".local-status h1")).to_have_text("Восстановление доступа")
    page.get_by_text("К пациентам", exact=True).click()
    expect(page.locator(".local-status h1")).to_have_text("Пациенты")
    def deliver(age=0):
        page.evaluate("""age => window.dispatchEvent(new CustomEvent("clevervet-mobile:test3-stay-token:v1",
          {detail:{version:1,token:"local-login-fixture",capturedAt:Date.now()-age,expiresAt:Date.now()+180000}}))""", age)
    deliver(200000)
    assert not calls
    for status, message in [(401, "Токен недействителен"), (403, "Доступ запрещён"), (0, "Браузер не смог")]:
        deliver()
        expect(page.locator(".connect-page .error")).to_contain_text(message)
        expect(page.locator(".patient-card-counters")).to_have_count(0)
    status = 200
    deliver()
    counters(page)
    counters(page, index=1)
    assert [calls[f"/api/medical-records/stand-card-{i}/prescription-chains"] for i in [1, 2]] == [1, 1]
    button(page, "Настройки").click()
    expect(page.get_by_label("Разрешить редактирование")).to_be_disabled()
    expect(page.locator(".compact-settings")).to_contain_text("Подключено к CleverVet")
    page.reload()
    counters(page)
    button(page, "Настройки").click()
    button(page, "Выйти").click()
    expect(page.locator(".local-status")).to_be_visible()
    saved_calls = calls.copy()
    deliver()
    page.reload()
    expect(page.locator(".local-status")).to_be_visible()
    assert calls == saved_calls
    assert not any(path.startswith("/fixtures/") for path in seen)


def motion(page):
    page.goto("/demo/?motion=2")
    expect(page.locator(".compact-feed-patient-count")).to_have_count(2)
    summary = page.locator(".ward-category > summary").first
    popup = page.locator(".ward-category > .ward-dropdown").first
    summary.click()
    expect(popup).to_have_css("animation-name", "preview-open")
    expect(popup).to_have_css("animation-duration", "0.16s")
    page.keyboard.press("Escape")
    expect(popup).to_be_hidden()
    button(page, "Свернуть меню").click()
    button(page, "Развернуть меню").click()
    expect(page.locator(".desktop-brand-copy")).to_have_css("animation-duration", "0.18s")
    page.emulate_media(reduced_motion="reduce")
    summary.click()
    expect(popup).to_have_css("animation-name", "none")
    page.keyboard.press("Escape")
    page.emulate_media(reduced_motion="no-preference")
    page.goto("/demo/")
    counters(page)
    button(page, "Общая лента").click()
    summary.click()
    expect(popup).to_have_css("animation-name", "none")
    page.keyboard.press("Escape")


def test3_snapshot(page, origin, baseline, big, reference_dist):
    # Serve the explicitly selected reference only inside this browser context.
    if baseline:
        dist = reference_dist
        def original(route):
            path = urlsplit(route.request.url).path
            if path == "/":
                return route.fulfill(path=dist / "index.html", content_type="text/html; charset=utf-8")
            if re.fullmatch(r"/assets/[\w.-]+\.(js|css)", path):
                mime = "text/javascript" if path.endswith(".js") else "text/css"
                return route.fulfill(path=dist / path[1:], content_type=mime + "; charset=utf-8")
            route.abort()
        page.route(origin + "/**", original)
    page.goto("/")
    if not baseline:
        page.get_by_text("Примеры Test3", exact=True).click()
    if big:
        page.get_by_label("Большой набор: 360 назначений").check()
    button(page, "Открыть демо").click()
    button(page, "Общая лента").click()
    expect(page.locator(".compact-feed-patient-count").first).to_be_visible(timeout=15000)
    result = {"general": page.locator(".compact-feed-patient-count").all_inner_texts()}
    button(page, "Пациенты").click()
    result["patients"] = page.locator(".desktop-patients-table tbody tr").count()
    page.locator(".desktop-patients-table tbody tr").first.press("Enter")
    result["card"] = page.locator(".desktop-patient-card h2").inner_text()
    button(page, "Назначения").click()
    expect(page.locator(".work-count").first).to_be_visible()
    result["orders"] = page.locator(".work-count").all_inner_texts()
    result["feed"] = page.locator(".work-item .work-row-top").all_text_contents()[:3]
    button(page, "Сетка").click()
    grid = page.get_by_role("dialog", name="Сетка назначений")
    expect(grid.locator(".grid-row").first).to_be_visible()
    result["grid"] = grid.locator(".hour-cell.current").all_inner_texts()
    page.keyboard.press("Escape")
    button(page, "Архив").click()
    expect(page.locator(".archive-row").first).to_be_visible()
    result["archive"] = page.locator(".archive-row strong").all_text_contents()
    page.context.close()
    return result


def refresh_and_sizes(page, calls):
    page.clock.install(time=CLOCK)
    page.goto("/demo/")
    counters(page)
    button(page, "Настройки").click()
    option = page.get_by_label("Автообновление каждые 60 секунд")
    page.clock.fast_forward(61000)
    assert calls[WARD] == 1
    option.check()
    with page.expect_response("**" + SECOND):
        page.clock.fast_forward(61000)
    expect(page.locator(".compact-settings")).to_contain_text("Данные обновлены в")
    assert [calls[key] for key in [WARD, FIRST, SECOND]] == [2, 2, 2]
    option.uncheck()
    page.clock.fast_forward(61000)
    assert calls[WARD] == 2
    for width in [1024, 768, 390, 320]:
        page.set_viewport_size({"width": width, "height": 740})
        expect(page.get_by_label("Тема интерфейса")).to_have_count(1 if width >= 1024 else 0)
        no_overflow(page)
        button(page, "Пациенты").click()
        counters(page)
        no_overflow(page)
        button(page, "Настройки").click()


def guard_server(ctx, origin):
    request = ctx.request
    assert request.get("/fixtures/info").status == 403
    assert request.get("/api/stand/branches").status == 404
    assert request.get("/.stand-local/stand.sqlite").status == 404
    assert request.get("/local/server.py").status == 404
    assert request.post("/api/branches").status == 405
    assert request.get("/", headers={"Host": "invalid.local"}).status == 403
    headers = {"X-Local-Fixture": "1", "Origin": origin}
    assert request.get("/fixtures/info", headers={**headers, "Authorization": "Bearer dummy"}).status == 403
    assert request.post("/fixtures/change/move", data={}, headers={**headers, "Origin": "https://invalid.local"}).status == 403
    assert request.post("/fixtures/change/delete-patient", headers=headers,
                        data={"location": data.OBSERVATION, "patient": "stand-patient-3"}).status == 403
    assert request.get("/fixtures/info", headers=headers).ok


def run(capture, reference_dist):
    errors = []
    external = []
    if capture:
        capture.mkdir(exist_ok=True, parents=True)
    with LocalServer(0) as server, sync_playwright() as pw:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"

        def watch(browser, mobile=False, fixed=True):
            profile = pw.devices["iPhone 13"] if mobile else {"viewport": {"width": 1440, "height": 900}}
            ctx = browser.new_context(**profile, base_url=origin, service_workers="block", timezone_id="Europe/Moscow")
            seen = Counter()

            def local(route):
                req = route.request
                if req.url.startswith(("blob:" + origin + "/", "data:")):
                    return route.continue_()
                if req.url.startswith(origin + "/"):
                    assert "authorization" not in req.headers
                    seen[urlsplit(req.url).path] += 1
                    return route.continue_()
                external.append((urlsplit(req.url).scheme, urlsplit(req.url).netloc))
                route.abort()
            ctx.route("**/*", local)
            page = ctx.new_page()
            page.set_default_timeout(7000)
            if fixed:
                page.clock.set_fixed_time(CLOCK)
            page.on("pageerror", lambda err: errors.append(str(err)))
            return page, seen

        try:
            with pw.chromium.launch() as chromium, pw.webkit.launch() as webkit:
                main, requests = watch(chromium)
                guard_server(main.context, origin)
                test_connection(main, origin, requests)
                print("PASS loopback, isolation, Test3 login errors, read-only client, restore and logout", flush=True)
                desk, desktop_calls = watch(chromium)
                phone, mobile_calls = watch(webkit, True)
                for page, calls in [(desk, desktop_calls), (phone, mobile_calls)]:
                    desktop = page is desk
                    page.goto("/demo/")
                    counters(page)
                    counters(page, index=1)
                    assert [calls[key] for key in [WARD, FIRST, SECOND]] == [1, 1, 1]
                    no_overflow(page)
                    check_settings(page, desktop, capture)
                    feeds_and_grid(page, desktop)
                    print("PASS", "Chromium" if desktop else "WebKit iPhone", "cold start, settings, feeds, grid, archive", flush=True)
                test, _ = watch(chromium)
                edge_cases(test)
                motion(test)
                print("PASS slow, retry, empty, incomplete, switch while loading, shift boundary, motion", flush=True)
                page, calls = watch(chromium, fixed=False)
                refresh_and_sizes(page, calls)
                print("PASS automatic refresh 60s and widths 320-1024", flush=True)
                for big in [False, True]:
                    reference = test3_snapshot(watch(chromium)[0], origin, True, big, reference_dist)
                    candidate = test3_snapshot(watch(chromium)[0], origin, False, big, reference_dist)
                    assert candidate == reference, (big, candidate, reference)
                print("PASS compared original Test3 and local session, small and 360-order samples", flush=True)
                changes(desk, phone)
                assert not errors, errors
                assert not external, external
                print("PASS synthetic result, history, photo, transfer, permissions, zero external requests")
        finally:
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--captures", type=Path)
    parser.add_argument("--reference-dist", type=Path, required=True)
    args = parser.parse_args()
    if not (args.reference_dist / "index.html").is_file():
        parser.error("--reference-dist must contain a built Test3 index.html")
    run(args.captures, args.reference_dist.resolve())
