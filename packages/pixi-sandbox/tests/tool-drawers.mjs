/** Exercise the same toolbar buttons a player uses. Loading a different map closes the drawer. */
export async function openDrawer(page, id) {
  const trigger = page.locator('#toggle-' + id);
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
  await page.locator('#' + id).waitFor({ state: 'visible' });
}
