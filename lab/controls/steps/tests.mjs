/** Virtual clock tests: node tools/shot.mjs --url "lab/controls/?test" --script lab/controls/steps/tests.mjs  (ONLY=throw,sea limits them to tests whose names contain one of the words) */
export default async ({ page, log }) => {
  const { failed, text } = await page.evaluate((only) => window.lab.test(only), process.env.ONLY || undefined);
  log(`\n${text}\n\n${failed ? `${failed} claims failed` : 'all claims hold'}`);
  if (failed) process.exitCode = 1;
};
