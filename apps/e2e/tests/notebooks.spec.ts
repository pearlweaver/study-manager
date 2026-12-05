import { expect, isPhone, signIn, test } from "./helpers";

test.describe("Lernhefte", () => {
  test.beforeEach(async ({ page }) => signIn(page));

  test("legt ein Lernheft an, importiert Text und zeigt die Quelle", async ({ page }) => {
    await page.goto("/notebooks");
    await page.getByLabel("Name").fill("E2E Analysis");
    await page.getByRole("button", { name: "Anlegen", exact: true }).click();
    await expect(page.getByText("E2E Analysis")).toBeVisible();
    await page.getByRole("button", { name: "Öffnen", exact: true }).first().click();

    await page.getByRole("button", { name: "Quelle hinzufügen" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Art").selectOption("text");
    await dialog.getByLabel("Titel").fill("Mitschrift");
    await dialog.getByLabel("Inhalt").fill("Der Satz des Pythagoras gilt im rechtwinkligen Dreieck.");
    await dialog.getByRole("button", { name: "Hinzufügen" }).click();

    await expect(page.getByText("Mitschrift")).toBeVisible();
    await page.getByRole("button", { name: "Ansehen" }).click();
    await expect(page.getByRole("dialog").getByText("Satz des Pythagoras")).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Schließen" }).click();
  });

  test("erklärt dem Chat, dass zuerst ein Schlüssel nötig ist", async ({ page }) => {
    await page.goto("/notebooks");
    await page.getByLabel("Name").fill("E2E Chat");
    await page.getByRole("button", { name: "Anlegen", exact: true }).click();
    await page.getByRole("button", { name: "Öffnen", exact: true }).first().click();

    await expect(page.getByRole("heading", { name: "Chat", exact: true })).toBeVisible();
    await page.getByLabel("Frag zu deinen Quellen…").fill("Was ist ein Grenzwert?");
    await page.getByRole("button", { name: "Senden", exact: true }).click();
    await expect(page.getByText("Gib zuerst deinen API-Schlüssel ein.")).toBeVisible();
  });

  test("zeigt die Lernhefte auf dem Handy ohne Überlauf", async ({ page }) => {
    test.skip(!isPhone(page), "nur auf schmalen Bildschirmen");
    await page.goto("/notebooks");
    await expect(page.getByRole("heading", { level: 1, name: "Lernhefte" })).toBeVisible();
    const overflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflows).toBe(false);
  });
});
