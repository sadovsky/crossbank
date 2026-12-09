import { test, expect, Page } from "@playwright/test";

const state = (page: Page) =>
  page.evaluate(() => {
    const { decks, bank } = (window as any).crossbank;
    const d = (x: any) => ({ mode: x.playMode, frames: x.frameCount, rate: x.liveRate, starved: x.starved, loaded: x.loaded });
    return { A: d(decks.A), B: d(decks.B), regs: bank.slots.map((s: any) => (s ? s.clip?.l.length ?? 0 : null)) };
  });

test("powers on, runs both demo carts, loops, chops and banks a register", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await page.click(".power");
  await expect(page.locator(".deck-A .deck-title")).toContainText("Neon Bank");
  await expect(page.locator(".deck-B .deck-title")).toContainText("Hex Garden");
  await page.waitForTimeout(2000);
  let s = await state(page);
  expect(s.A.frames).toBeGreaterThan(60);
  expect(s.B.frames).toBeGreaterThan(60);

  // Loop 4 beats, hold a slice, then chop.
  await page.locator(".deck-A .loops .btn", { hasText: /^4$/ }).click();
  await page.waitForTimeout(300);
  expect((await state(page)).A.mode).toBe("loop");
  await page.locator(".deck-A .chops .btn", { hasText: "BOUNCE" }).click();
  await page.waitForTimeout(300);
  expect((await state(page)).A.mode).toBe("chop");
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(300);
  expect((await state(page)).A.mode).toBe("live");

  // Screw slows the emulator itself.
  await page.keyboard.press("KeyZ");
  await page.waitForTimeout(2500);
  const f1 = (await state(page)).A.frames;
  await page.waitForTimeout(2000);
  const fps = ((await state(page)).A.frames - f1) / 2;
  expect(fps).toBeGreaterThan(36);
  expect(fps).toBeLessThan(48);
  await page.keyboard.press("KeyZ");

  // Store and recall a register.
  await page.keyboard.press("Shift+KeyA");
  await expect.poll(async () => (await state(page)).regs[0]).toBeGreaterThan(1000);
  await page.keyboard.press("KeyA");
  await page.waitForTimeout(300);
  s = await state(page);
  expect(s.A.loaded && s.B.loaded).toBe(true);

  // Master output is not silent.
  const rms = await page.evaluate(async () => {
    const g = await (window as any).crossbank.engine.grab(1);
    let t = 0;
    for (const v of g.l) t += v * v;
    return Math.sqrt(t / g.l.length);
  });
  expect(rms).toBeGreaterThan(0.005);
  expect(errors).toEqual([]);
});
