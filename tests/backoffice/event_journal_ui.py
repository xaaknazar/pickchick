"""«Журнал событий» (event-journal-browser.test.mjs): synthetic data only."""
import os
import sys
from playwright.sync_api import sync_playwright, expect

BASE = sys.argv[1]
SHOTS = ".local/event-journal-ui"


def clean(locator):
    for text in locator.all_inner_texts():
        assert "—" not in text and "–" not in text, text
        assert "тест" not in text.lower(), text


def fits(page, what):
    wide = page.evaluate(
        """() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map((e) => e.tagName + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right))"""
    )
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (what, wide)


with sync_playwright() as p:
    chrome = os.environ.get("BACKOFFICE_CHROME")
    browser = p.chromium.launch(**({"executable_path": chrome} if chrome else {}))
    context = browser.new_context(
        viewport={"width": 1280, "height": 900}, locale="ru-RU", accept_downloads=True
    )
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(BASE + "/")

    # Only the journal tab: «Пользователи» are off for this person.
    expect(page.get_by_test_id("au-tab-journal")).to_have_attribute("aria-pressed", "true")
    expect(page.get_by_test_id("au-tab-users")).to_have_count(0)
    rows = page.get_by_test_id("ej-row")
    # The cabinet of the setup (the device, the access file, the card), then the cash desk,
    # newest first.
    expect(rows).to_have_count(6)
    card = rows.filter(has_text="Карточка сотрудника сохранена")
    expect(card).to_contain_text("Кабинет")
    expect(card).to_contain_text("Синтетический управляющий")
    expect(card).to_contain_text("Новая кассирша на точке")
    expect(rows.nth(3)).to_contain_text("Приём заказов закрыт")
    expect(rows.nth(3)).to_contain_text("Синтетический гость кассы")
    expect(rows.nth(4)).to_contain_text("Внесение")
    expect(rows.nth(4)).to_contain_text("12 345,50 ₸")
    expect(rows.nth(4)).to_contain_text("Синтетическая Алия")
    expect(rows.nth(5)).to_contain_text("Вход по ПИН")
    expect(page.get_by_test_id("ej-summary")).to_contain_text("время Алматы. Событий: 6.")
    clean(page.locator("main"))
    page.screenshot(path=f"{SHOTS}/journal-1280.png", full_page=True)
    fits(page, "1280")

    # The type filter asks the server again.
    page.get_by_test_id("ej-type").select_option(label="Внесение и изъятие")
    page.get_by_test_id("ej-show").click()
    expect(rows).to_have_count(1)
    expect(rows.nth(0)).to_contain_text("Внесение")

    # The CSV of what is shown: BOM, «;», the reason never read as a formula.
    with page.expect_download() as info:
        page.get_by_test_id("ej-csv").click()
    download = info.value
    assert download.suggested_filename.startswith("pickchick-journal-"), download.suggested_filename
    data = open(download.path(), "rb").read().decode("utf-8")
    assert data.startswith("﻿"), data[:10]
    lines = data[1:].split("\r\n")
    assert len(lines) == 2, lines
    assert lines[0].startswith('"Время (Алматы)";"Точка";"Где"'), lines[0]
    assert '"12345,50"' in lines[1], lines[1]
    assert "\"'=SUM(A1) размен\"" in lines[1], lines[1]

    # The search by the reason: any case; the CSV is what was found.
    page.get_by_test_id("ej-type").select_option(value="")
    page.get_by_test_id("ej-text").fill("РАЗМЕН")
    page.get_by_test_id("ej-show").click()
    expect(rows).to_have_count(1)
    expect(rows.nth(0)).to_contain_text("Внесение")
    expect(page.get_by_test_id("ej-summary")).to_contain_text("Причина содержит «РАЗМЕН».")
    with page.expect_download() as info:
        page.get_by_test_id("ej-csv").click()
    assert info.value.suggested_filename.endswith("-search.csv"), info.value.suggested_filename
    found = open(info.value.path(), "rb").read().decode("utf-8")[1:].split("\r\n")
    assert len(found) == 2 and "размен" in found[1], found
    page.get_by_test_id("ej-text").fill("нет такой причины")
    page.get_by_test_id("ej-show").click()
    expect(rows).to_have_count(0)
    page.screenshot(path=f"{SHOTS}/journal-search-1280.png", full_page=True)
    page.get_by_test_id("ej-text").fill("")

    # The employee filter: the names of the answer.
    page.get_by_test_id("ej-type").select_option(value="")
    page.get_by_test_id("ej-person").select_option(label="Синтетическая Алия")
    page.get_by_test_id("ej-show").click()
    expect(rows).to_have_count(2)

    # Refusals in words, before the server is asked.
    page.get_by_test_id("ej-person").select_option(value="")
    page.get_by_test_id("ej-receipt").fill("12a")
    page.get_by_test_id("ej-show").click()
    expect(page.get_by_role("alert")).to_have_text("Номер чека - целое число без знаков.")
    page.get_by_test_id("ej-receipt").fill("")
    page.get_by_test_id("ej-from").fill("2026-01-01")
    page.get_by_test_id("ej-to").fill("2026-03-01")
    page.get_by_test_id("ej-show").click()
    expect(page.get_by_role("alert")).to_have_text("Период - не больше 31 дня.")
    clean(page.locator("main"))

    # A phone: no page scroll sideways, the rows as cards.
    page.goto(BASE + "/")
    page.set_viewport_size({"width": 390, "height": 844})
    expect(rows).to_have_count(6)
    fits(page, "390")
    clean(page.locator("main"))
    page.screenshot(path=f"{SHOTS}/journal-390.png", full_page=True)

    assert not errors, errors
    browser.close()
