"""«Явки с кассы» in «Табель» (attendance-browser.test.mjs): synthetic data only."""
import os
import sys
from playwright.sync_api import sync_playwright, expect

with sync_playwright() as p:
    chrome = os.environ.get("BACKOFFICE_CHROME")
    browser = p.chromium.launch(**({"executable_path": chrome} if chrome else {}))
    page = browser.new_page(viewport={"width": 1440, "height": 1000}, locale="ru-RU")
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(sys.argv[1])
    expect(page.get_by_role("heading", name="Смены и команда")).to_be_visible()
    page.get_by_role("button", name="Табель", exact=True).click()
    marks = page.get_by_test_id("wf-marks")
    expect(marks.get_by_role("heading", name="Отметки для проверки")).to_be_visible()
    expect(page.get_by_text("Отметки с кассы приходят сами", exact=False)).to_be_visible()
    cashier = marks.get_by_role("row").filter(has_text="Синтетическая Алия")
    expect(cashier).to_contain_text(
        "приход 09:00:12, уход 17:30:05, с кассы, закрыл менеджер смены"
    )
    expect(cashier).to_contain_text("09:00:12 - 17:30:05, 8 ч 29 мин")
    cook = marks.get_by_role("row").filter(has_text="Синтетический Ерлан")
    expect(cook).to_contain_text("Нет ухода: смена на кассе ещё открыта")
    expect(cook.get_by_role("button", name="Внести явку", exact=True)).to_be_visible()
    expect(marks.get_by_role("heading", name="Неизвестные сотрудники кассы")).to_be_visible()
    expect(marks).to_contain_text("Неизвестный сотрудник кассы, код")
    expect(marks).to_contain_text("приход, с кассы")
    for text in marks.all_inner_texts():
        assert "—" not in text and "–" not in text, text
        assert "тест" not in text.lower(), text
    page.screenshot(path=".local/attendance-ui/marks-1440.png", full_page=True)

    cashier.get_by_role("button", name="Подтвердить", exact=True).click()
    expect(page.get_by_role("heading", name="Фактическая явка", exact=True)).to_be_visible()
    expect(page.get_by_label("Оплачиваемые интервалы")).to_have_value("09:00-17:30")
    expect(page.get_by_label("Подтверждение", exact=True)).to_have_value("approved")
    expect(page.get_by_label("Примечание / основание явки")).to_have_value("По отметкам с кассы")
    page.get_by_label("Причина добавления или изменения").fill("Подтверждаю явку по кассе")
    page.get_by_role("button", name="Сохранить", exact=True).click()
    expect(page.get_by_role("heading", name="Фактическая явка", exact=True)).to_have_count(0)
    expect(marks.get_by_role("row").filter(has_text="Синтетическая Алия")).to_have_count(0)
    expect(marks.get_by_role("row").filter(has_text="Синтетический Ерлан")).to_have_count(1)

    page.set_viewport_size({"width": 393, "height": 900})
    page.screenshot(path=".local/attendance-ui/marks-393.png", full_page=True)
    assert errors == [], errors
    browser.close()
print("attendance ui ok")
